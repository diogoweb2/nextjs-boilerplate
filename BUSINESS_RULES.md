# Business Rules — Family Budget

The source of truth for how this app ingests statements, groups merchants, categorizes
spending, and computes analytics & insights. Keep this in sync with code changes.

> Privacy: this repo is **public**. We never store cardholder names or addresses. All
> pages are behind master-password auth (`proxy.ts`), and every Server Action re-checks auth
> via `requireAuth()` (`app/lib/auth-guard.ts`). Statement CSVs are gitignored (`*.csv`).

---

## 1. Data sources & CSV formats

The user uploads four CSV exports: two **credit cards** (Master, Amex) and two **banks**
(Tangerine chequing, Scotia chequing). Source is auto-detected from the header row
(`app/lib/csv.ts` → `detectSource`), and each upload button passes a hint that the server
validates (mismatch = clear error). Type alias `ImportSource = 'master' | 'amex' |
'tangerine' | 'scotia' | 'manual'`.

**`manual`** is not an import source: it marks **app-generated synthetic rows** — the goal
funding/withdrawal ledger offsets (§10b, externalId `goal:…`, payees `Goal Funding` /
`Goal Withdrawal`). These belong to no bank or card account, so every source-whitelisted
consumer (bank balances / emergency fund, cashflow schedule, per-account filters, card
outstanding, **and the digest's "$X new" charge window — `recentCharges`**) drops
them structurally; the older `externalId NOT LIKE 'goal:%'` exclusions
remain as belt-and-suspenders. `manual` rows still flow through `loadAllFlows`, so
budget / analytics / 50-30-20 semantics are unchanged.

### Master card (RBC-style)
Header includes `Merchant Category Description` and `Reference Number`.
Columns used: `Date` (ISO `YYYY-MM-DD`), `Posted Date`, `Reference Number`, `Card Number`
(masked → last 4 only), `Merchant Category Description`, `Merchant Name`,
`Merchant Country Code`, `Amount` (`$1,234.56`, payments negative).
Dropped (PII): `Name on Card`.
> **Rogers Bank** credit-card exports use this same format and ingest as `master` (extra
> columns — Activity Type/Status, Merchant City/State/Postal, Rewards — are ignored). No
> separate source/parser. See `AUTO_SYNC_PLAN.md`.

### Amex
Header includes `Card Member` and `Account #`.
Columns used: `Date` (`10 Jun 2026`), `Date Processed`, `Description`, `Account #`
(→ last 4 only), `Amount` (plain number, charges positive, payments negative).
Dropped (PII): `Card Member`. The `Description` is fixed-width
(`<merchant>   <city/phone>`); we keep the part before the first run of 2+ spaces.

### Tangerine (bank)
Header `Date,Transaction,Name,Memo,Amount`. Date is `MM/DD/YYYY`; `Name` is the
description, `Memo` the sub-description; `Amount` is signed (`+` deposit, `−` debit).

### Scotia (bank)
Header `Filter,Date,Description,Sub-description,Type of Transaction,Amount,Balance`. The
leading `Filter` cell is ignored. Date is ISO; `Amount` is signed. `Balance` is **never**
used (so duplicate rows collapse — see Dedup).

### Sign convention (unified)
- **Positive = money out** (expense). **Negative = money in** (income / refund / card payment).
- Card exports already follow this and are stored verbatim. Bank CSVs use the opposite sign
  (`+` = deposit), so bank amounts are **negated** on import (`app/lib/csv.ts` → `bankRow`).
- Stored as `numeric(10,2)`.

### Flow (`transactions.flow`)
Every row has a `flow`: `expense` | `income` | `transfer`.
- **expense** — all spending (cards + bank bills/purchases/mortgage/investment). Drives every
  existing spend page (Overview, Trends, Custom, Insights), which now `filter(flow ===
  'expense')` via `loadEnriched`.
- **income** — bank deposits (salary, family support, insurance, benefits, …). Powers the
  Income page only; never netted against spend.
- **transfer** — inter-account moves and ignored card payments. Excluded from all analytics
  but still visible on Activity. `loadAllFlows` returns every non-payment row (all flows) for
  the Income page.

A transaction's flow can be **overridden manually** from the Activity row editor (`setTxnFlow`,
`app/actions/transactions.ts`) — the fix for a mis-pressed dashboard transfer review. Choosing
`transfer` also moves the row to the neutral `Transfer` category; `expense`/`income` change only the
flow (adjust the category with the picker). Setting `transfer` drops the row out of spend, the Income
page, the runway burn and safe-to-move, while the Emergency Fund still moves the account balance (§12 —
it ignores flow).

### Bank classification (`app/lib/bank-classify.ts`)
`classifyBank(row)` is pure and maps each bank row → `{ flow, category, merchant, recurring }`
by description + sub-description + sign. Highlights (owner-confirmed):
- **Income**: BGRS/Sirva/PAYROLL → Salary (self, Tangerine); UHN payroll → Salary (partner,
  Scotia); PEREIRA/Aparecida/TransferWise → Family Support; Canada Life/Manulife/Sun Life →
  Insurance; CCB/carbon rebate → Benefits; tax refund → Tax Refund; Interest Paid → Interest;
  unknown deposits → Other Income.
- **Inter-account transfer (ignored)**: Tangerine "EFT Withdrawal to THE BANK OF NO[VA
  SCOTIA]" ↔ the matching Scotia "investment / Tangerine" credit.
- **Bank expenses**: mortgage payment → Home; Toronto Tax → Home; Toronto Hydro/Water → Home
  (all four are the consolidated house costs); Goodlife/Planet Fitness → Health; New
  Haven/Kumon → Kids; Koodo → Subscriptions; Highway 407 → Cars; service charge → Bank Fees;
  abm withdrawal → Cash; `pos purchase` → the normal merchant-learning path (merchant text in
  the sub-description).
- **Scotia "customer transfer dr."** split, decided on the **sub-description, not the amount**
  (the monthly extra mortgage payment is deliberately variable): sub `Mb-Transfer` → **Home /
  Mortgage** (extra principal, any amount); **blank** sub → **Investment (iTrade)**;
  `Mb-Credit Card/Loc Pay` → CC Payment. Either side can be reclassified per-transaction, and
  an unusually large `Mb-Transfer` is queued for review, unless it matches the suggested extra
  (§ review queues).
- **Investment** (incl. Scotia iTrade) is an **expense** in category `Investment` (so the
  income−spend gap reflects it; trivially re-bucketed later).

### Credit-card payments from banks (avoid double counting)
A bank payment toward a card whose own statement we import is a duplicate of tracked spending,
so it is marked `transfer` (ignored). Before we have a statement it is a real **CC Payment**
expense. Cutoffs (`CARD_TRACKED_SINCE`): **Amex `2024-12-01`**, **Rogers Mastercard
`2025-06-01`**. Visa & MBNA have no statements → always CC Payment.

### Payments vs refunds
- **Card payments** ("PAYMENT THANK YOU" / "PAYMENT RECEIVED - THANK YOU", or a Master
  negative row with no category) are flagged `is_payment = true` and **excluded from all
  spend analytics**. They remain visible on the Activity page (toggle "Hide payments").
- **Refunds** (other negative amounts, e.g. an Amazon return) are kept and **net against**
  spending in totals/categories — **and in `ytdNet` / the net trajectory**. Every net figure
  sums *signed* `expense` amounts; nothing filters on `amount > 0`. (Until 2026-09 the net
  definitions dropped negatives, so a refund was money back the trajectory never credited.)
- **Cashback redemptions** ("CashBack / Remises" on the Master/Rogers export) are **income**,
  not a refund and not a payment: `parseMaster` books them `flow = 'income'` under **Other
  Income**. They are money *earned*, so they belong on the income side of the net rather than
  netted against an unrelated purchase.

### Dedup (`external_id`, unique)
- Master: `master:<Reference Number>`.
- Amex (no stable ref): `amex:<sha256(date|description|amount|account)[:24]>`.
- Tangerine: `tangerine:<sha256(date|name|amount)>`.
- Scotia: `scotia:<sha256(date|description|subdesc|amount)>` (Balance excluded).
Re-uploading the same file — or re-uploading a fuller month that overlaps an earlier partial
upload — is idempotent; duplicates are counted as "skipped". The intended rule is **same
date + vendor + amount ⇒ duplicate**, so two genuinely-identical same-day rows collapse to one.

### Import batches
Every upload creates an `import_batches` row (source, filename, period label = latest
transaction month in the file, counts). "Undo" deletes a batch and its transactions.

---

## 2. Merchant normalization (`app/lib/normalize.ts`)

Goal: turn messy descriptions into a stable grouping **key**.
`normalizeKey(raw)` steps:
1. Fix mojibake (`Â ` → space), collapse whitespace.
2. For Amex, strip the trailing city/phone (cut at first run of 2+ spaces).
3. Strip processor prefixes: `PAYPAL *`, `SQ *`, `TST-`/`TST*`, `SP ` (Amex Square), `NTS `
   → keep the remainder (`PAYPAL *HOMEDEPOTCA` → `homedepotca`).
4. Cut at `/` and `(` (`PRESTO MOBI/RWHSK…` → `presto mobi`; `FORTINOS (LAWRENCE…` → `fortinos`).
5. Remove `#1234` store numbers.
6. Tokenize on non-alphanumerics; drop "random" tokens (reference codes that mix letters+digits
   ≥5 chars like `255ZD3II3`, and pure numbers like store/phone numbers).
7. Lowercase join → key. `prettify(key)` → Title Case display name for new merchants.

This is deterministic and unit-friendly. Brand-level grouping (all Amazon variants → one
merchant) is **not** hardcoded here — it lives in editable DB rules (below).

---

## 3. The learning layer — `merchant_rules`

On import (`app/actions/import.ts` → `resolveMerchants`), each row's key is matched against
`merchant_rules`:
- `exact_key`: `pattern === key`. Auto-created the first time a new key is seen.
- `contains`: `key.includes(pattern)`. Created by seeds and by user "teach" actions.

Matching order: exact key first; then `contains` rules sorted by **priority desc, then
pattern length desc** (so `costco gas` beats a hypothetical `costco`). Seed `contains` rules
use `priority = pattern.length`.

If nothing matches, a new merchant is created from `prettify(key)`, plus an `exact_key` rule,
and (for Master rows) its category is guessed from the Master category description
(`masterCategoryFor`). New merchants visible to later rows in the same batch.

### How teaching persists (so future uploads "just work")
All actions live in `app/actions/merchants.ts`:
- **Rename** (`renameMerchant`): updates `merchants.name`. The key still maps; past & future
  rows show the new name.
- **Set category** (`setMerchantCategory`): updates `merchants.category_id`. Applies to all
  past & future transactions via the effective-category rule.
- **Mark recurring / special default** (`setMerchantFlags`): updates `merchants.default_*`.
  Future same-merchant rows inherit it (e.g. mark "Dental" special once → auto-special next
  month).
- **Merge** (`mergeMerchants`): repoints the losers' transactions + rules to the winner and
  deletes the losers. Future imports of the losers' patterns resolve to the winner.
- **Teach a substring** (`addContainsRule`): adds a `contains` rule AND retroactively repoints
  existing matching transactions.

### AI merchant-name cleanup (`scripts/merchant-names.ts`, `app/actions/merchant-names-ai.ts`)
Bank labels are shouty and truncated (`MECP ARROWHEAD PPARK`). A model proposes human
names; **the owner accepts each one**, and accepting just calls the ordinary rename — so
the whole learning layer above applies unchanged: the `exact_key` rule still maps the
statement key to that merchant **row**, and the displayed name is `merchants.name`, so
**every past and future import shows the new name with no rule edit**.

Three entry points, same contract (propose → confirm → `merchants.name` only; categories,
flags, rules and transactions are never touched):
- **Batch, in-app** — Merchants page, "Clean up new merchant names". Reviews only merchants
  created **after the last batch run**, checkbox-per-proposal, `Apply N`. Uses OpenRouter.
- **One merchant** — the ✨ button beside a name on the Merchants page and in the Activity
  row editor. Shows a chip with the suggestion + `Use`. A one-off; it does **not** move the
  watermark.
- **Batch, CLI** — `npm run merchants:names` (dry run → `.scratch/merchant-renames.md`, edit
  it, then `npm run merchants:names -- --apply`). Uses the Claude CLI subscription with
  WebSearch, so unfamiliar acronyms get looked up. `--days=N` limits by merchant age.

The **watermark** is the newest `merchant_name_runs.ran_at`; both batch flows write a row
when they apply, so they never re-review each other's work. Applying stamps the run even if
every proposal was rejected — "I looked at these" is the point. Skipped on apply: any
merchant whose current name no longer matches what the report proposed to replace (CLI), and
any hallucinated/unknown id (both).

### Amount rules — "Remember" (`merchant_amount_rules`)
A finer-grained learning layer for merchants whose meaning depends on the **exact amount**
(e.g. `E-Transfer Out` $111.87 = the trailer rental). Clicking **Remember** on a transaction
(`upsertAmountRule`, `app/actions/transactions.ts`) saves merchant + exact amount → current
category + note (and doubles as saving the note). On import (`applyAmountRules`,
`app/actions/import.ts`) a matching new transaction gets that category and note auto-filled.
A remembered merchant+amount is treated as **already decided**: matched transactions are
**excluded from all transfer-review queues** (§10 import hook), and clicking Remember also
**dismisses any pending reviews** on existing transactions with the same merchant+amount.

**Catch-all labels never auto-categorize.** `E-Transfer Out`, `Bank Withdrawal`, `Cheque Withdrawal`
(`app/lib/ambiguous-merchants.ts`) are pinned to the `Other` merchant category (on every import and
on any merchant-category edit). Only a manual per-transaction edit or a remembered amount rule
(e.g. the $111.87 trailer parking) gives one a different category.

### Seeds (`app/lib/seed-data.ts`, applied by `db/seed.ts`)
- `CATEGORY_SEED`: starter categories with colors.
- `BRAND_SEED`: well-known merchants + `contains` patterns (Amazon, Costco/Costco Gas,
  Walmart, Fortinos, No Frills, Rexall, Dollarama, Presto, Tim Hortons, Petro-Canada,
  Canadian Tire/Gas, IKEA, Netflix/Spotify/Anthropic/YouTube as recurring, Oddbunch,
  Distributel, …). Seeding is idempotent and never clobbers user edits (skips existing names).

Run after a schema change: `npm run db:push && npm run db:seed`.

---

## 4. Categories & effective resolution

- A **merchant** has an optional default category. A **transaction** may override it.
- Each category has a **`kind`**: `expense` | `income` | `neutral` (default `expense`). It
  groups the Income page's source lines and keeps income/transfer buckets out of spend pickers.
  Income kinds: Salary, Family Support, Insurance, Benefits, Tax Refund, Interest, Other
  Income. Neutral: Transfer. Everything else is `expense` (incl. Home, Investment, CC Payment,
  Bank Fees, Cash).

### Category conventions (owner-confirmed consolidations)
- **Cars** — every cost of owning/driving a car: fuel (Costco Gas, Petro-Canada, Circle K, …),
  parking & parking tickets, tolls (Highway 407), maintenance/dealers/body shops (Woodbine
  Chevrolet, Mr Lube, Old Mill Cadillac, Wash Me Now), CAA, MTO, and the **car** half of
  Belair insurance. Answers "how much do we spend on cars?". (Replaced the old `Fuel` and
  `HouseCar` categories.)
- **Transport** — public transit only (Presto, TfL, GO/Union Station, Uber rideshare).
- **Home** — "cost to keep the house": Mortgage, Property Tax, Toronto Hydro, Toronto Water,
  and the **house** half of Belair. This is the single always-fixed category for the budget
  (replaced the standalone Mortgage & Property Tax categories). General home goods (IKEA,
  Home Depot, Wayfair, Canadian Tire) are **Shopping**, not Home.
- **Dental** — dental offices, split out of Health (e.g. In Path Dental, Lawrence Park Dental).
- **Subscriptions** — now also includes phone/internet (Koodo, Fido, Distributel).
- **Entertainment** — now also includes cannabis stores (Budhub, Fika), out of Health.

### Belair insurance annual split (`reconcileBelairSplit`, `app/actions/import.ts`)
Belair bills **once a year as two charges** — one for the car, one for the house, the **house
always the smaller**. After every import we group Belair's charges by calendar year and assign
the **lowest → Home** and the **rest → Cars** as transaction-level category overrides. It is
idempotent and re-applies automatically each year while the policy stays the same.
- Bank payees are resolved as fixed merchants by name (classifier-provided); a new one is
  seeded with the classifier's default category + recurring, then the transaction inherits
  them — so later edits to the merchant still win.
- **Effective category** = `transaction.category_id ?? merchant.category_id ?? Uncategorized`.
- **Effective recurring/special** = `coalesce(txn flag, merchant default, false)`.
  Transaction flags are tri-state (`true` / `false` / `null = inherit`). Marking or
  un-marking a transaction as recurring (↻ Subscription, `setTxnFlags`) teaches
  `merchants.default_recurring` (`true`/`false`) and clears every other transaction's
  per-txn override for that merchant — like `setTxnCategory` — so the whole merchant
  flips to/from subscription in one click, not just the clicked row. `isSpecial` has no
  such teaching shortcut; it stays a pure per-transaction flag.
- Deleting a category sets referencing merchants/transactions to `null` (Uncategorized).

### Dashboard categorize banner (`OtherCategoryBanner`, `app/page.tsx`)
Transactions of the shown month that are `Other`/`Uncategorized` and not dismissed are listed
on the dashboard with an **inline category dropdown**, so triage never needs the Activity page.
Picking a category and pressing **Save** runs the same `setTxnCategory` merchant-teaching path
as everywhere else (so every past/future charge from that merchant follows, except the
ambiguous bank labels). The row hides immediately and disappears for good on revalidation.
**Dismiss** is unchanged: it silences the prompt without categorizing.

#### AI suggestions — the one LLM call in this app (`app/lib/openrouter.ts`, `app/actions/categorize-ai.ts`)
**Suggest categories** sends only the visible rows (merchant label, amount, date), the app's
category list, and up to 6 already-taught merchant names per category — this household's own
habits ground the guess — to a cheap model over OpenRouter (default
`google/gemini-2.5-flash-lite`, override with `OPENROUTER_MODEL`). It returns
`{txnId, categoryId, reason}` per row.
- **Suggestions never write.** They pre-select the dropdown (accent border + ✨ reason) and
  nothing more; the owner still presses Save per row, or **Save N** for every pre-selected row.
  Changing a dropdown by hand clears that row's suggestion marker.
- Any category id the model invents, any unknown/duplicate txn id, is **dropped**, so a
  hallucination can never appear as a choice — only existing categories are offered.
- The key is server-only (`OPENROUTER_API_KEY`, gitignored `.env.local`); the button is hidden
  when it isn't set, and a failed call shows the reason inline and changes nothing.
- Everything else in the app stays deterministic — no LLM in ingest, categorization rules,
  analytics or insights.

### Manual split (`splitTransaction` / `unsplitTransaction`, `app/actions/transactions.ts`)
One real charge sometimes spans categories — e.g. a Walmart grocery run that also
includes $50 of kids' clothes. From the Activity row editor (Split), the user peels
**parts** off a transaction: each part becomes its own child row with its own amount,
category, and merchant label, and the **parent's amount is reduced** by the total peeled
off so the sum is unchanged — analytics never double-count. Tracked by a self-referencing
`transactions.split_parent_id` (cascade, so undoing a batch drops the children too).
- A part's **label** defaults to the parent merchant; reusing the same name keeps the
  same merchant (just a per-txn category override), while a **new** label creates a
  rule-less merchant (`merchant_rules` untouched). So future statements still resolve the
  original merchant to its normal category, and the carved-out spend stays a one-off that
  is **never** auto-categorized again.
- Children inherit the parent's date/source/card/batch; their `external_id` is
  `<parent>:split:<rand>` so re-imports (which skip the still-present parent id) leave the
  split intact. The original must keep a **positive remainder** (to fully reassign a row,
  just recategorize it). **Unsplit** deletes the children and folds their amounts back into
  the parent; merchants left orphaned are cleaned up by the merchants page's prune path.
- Run after pulling this change: `npm run db:push` (adds `split_parent_id`).

---

## 4b. Cardholder attribution ("who paid")

Each transaction shows who made the purchase, derived from the card's last-4 at display
time (`app/lib/cardholders.ts`). The name↔card mapping lives **only** in `.env.local`
(gitignored) — never in committed code or the DB:

```
PARTNER_CARDS=8616,11011   # last-4 of the partner's cards
PARTNER_NAME=Alice
SELF_NAME=Me
```

Any card not in `PARTNER_CARDS` is attributed to `SELF_NAME`. Defaults are neutral
("Partner" / "Me") so the public repo contains no real name. Surfaced on the Activity page
as a per-row badge plus a person filter.

## 5. Periods

- The **anchor** is the latest transaction month present in the data — **imported rows only**.
  Synthetic goal-ledger transactions (`external_id` starting `goal:` — contribution expenses
  and goal-spend income offsets, §10b) are dated by owner action, not by a statement, so they
  never advance the anchor (nor the anchor month's "as of" day). Payment-plan instalments (§29)
  are synthetic too; a charge moved into a plan keeps its (now $0) row, so planning the newest
  charge can't pull the anchor back either. Otherwise a goal action on
  e.g. July 2 would flip the app into July before any July statement is imported, marking June
  complete and inflating the monthly cap.
- **Manual month close** (`app/lib/anchor.ts`). On **days 1–3** of a month (Toronto time),
  while the data anchor is still last month (no new-month imported row yet), the dashboard
  shows a "Close <Month> now" button. Clicking it stores `budget_settings.closed_month`
  and the anchor becomes the month after it — so the monthly report, the surplus prompt
  and the dashboard roll forward without waiting for the first new-month charge to post.
  The owner accepts that a late charge for the closed month may still land afterwards.
  The close only ever moves the anchor forward (`max(data anchor, closed_month + 1)`); once
  real new-month data arrives it changes nothing and the button stays hidden.
  `loadAllFlows` refreshes the floor on every load; every caller uses the one `anchorMonth`.
- The period selector chooses `months ∈ {1, 3, 6, 12}` (default 3). The **current period** is
  the inclusive window `[anchor-(months-1), anchor]`; the **previous period** is the N months
  immediately before it (used for deltas / "what changed").
- Trends show up to 12 months ending at the anchor.
- "Exclude special" removes `is_special` transactions from all analytics (for one-off /
  reimbursable spend like flights or dental that insurance covers).
- **Activity page (`/transactions`)** filter precedence: explicit *All months* → an exact month
  → a window (2M/3M/6M/12M ending at the anchor) → **default = the current (latest) month**.
  The `PeriodSelector currentMonthDefault` prop drives this (no selection = current month, plus
  an explicit "All months" option). Deep-links carry `?category=<name>` to pre-select a category.

---

## 6. Analytics (`app/lib/analytics.ts`)

Payments are always excluded. Aggregations are computed in JS over the loaded rows.
- **Gross spend** = Σ positive amounts. **Refunds** = Σ negative (non-payment). **Net** = gross+refunds.
  `netOverRange` (the shared `ytdNet` definition) uses the same **net**, so Overview and the
  dashboard trajectory can no longer disagree by the size of a refund.
- **Count / Avg** are over purchases (amount > 0). Payment-plan instalments (§29) count toward
  gross/net and their category tile but are **not purchases**: they're left out of count, average,
  merchants, biggest purchases, the weekday mix and merchant concentration.
- **Category credits** (`categoryCredits`): income filed under an **expense-kind** category — a
  reimbursement (e.g. dental insurance under Dental) or a **goal-spend "applied to" a category**
  (Goals page → Spend → choose a category, e.g. pulling from a kitchen-reno goal into Home to
  cover that purchase; recorded as income in that category by `spendFromGoal`). `buildOverview`
  and `buildTrends` take these as an extra arg and **subtract them per category** (clamped at 0),
  so the covered/reimbursed spend drops out of that category's **tile, breakdown, and report** —
  matching the 50/30/20 rule's per-category net (§8). **Gross/Total spend, count, avg and Net are
  unchanged** (they stay gross-purchase figures); only the per-category numbers net. The headline
  total can therefore exceed the sum of the (netted) category tiles. Pass the credits via
  `loadCategoryCredits()` (pages that only load the expense set) or `categoryCredits(flows)`.
- **Category & merchant breakdowns**, **top transactions**, **weekday distribution**
  (weekend = Sat/Sun), **merchant concentration** (top-3 share), **12-month series**.
- **Same-period (apples-to-apples) deltas**: the previous-period figures (`prevGross`,
  `prevCount`, `prevAvg`) power the KPI tiles' ±% badges. When the current window reaches the
  **in-progress anchor month**, the previous period's matching month is clamped to the same
  **day-of-month** (the anchor's latest txn day) so a partial month is never compared against a
  full one (e.g. June 1–18 vs **May 1–18**, not all of May).
- **Biggest purchase** tiles/list (`largest`, `topTransactions`) exclude fixed bills via
  `isExcludedFromBiggest`: the `BIGGEST_PURCHASE_EXCLUDE_CATEGORIES` (= **Home**: mortgage,
  property tax, hydro, water) plus named recurring merchants in
  `BIGGEST_PURCHASE_EXCLUDE_MERCHANTS` (substring match, e.g. **Scholars**) so the headline isn't
  a fixed house/school bill. The same `isExcludedFromBiggest` filter is reused by the **top-3
  merchant concentration** insight (§7) so fixed bills don't dominate that headline either.
- **Dashboard category tiles** (`categoryCards`): Groceries, Cars, Shopping, Dining, Kids, Health,
  Uncategorized — each the current-period spend + same-period ±% delta; clicking one deep-links to
  `/transactions?category=<name>`. Total spend leads the same tile grid.

## 7. Insights (`app/lib/insights.ts`)

Pure, computed (no external/LLM calls). Cards include: top spending theme (category), biggest
category mover, new merchants (first ever seen this period), top-3 concentration warning
(fixed bills excluded via `isExcludedFromBiggest`; lists each merchant's amount),
unusual purchase (≥2× a merchant's typical and ≥ $80), a subscription check (recurring
merchants that didn't appear this period), and the **price-creep watchdog** (§18 — first card
when it fires, computed on full history so it survives period changes). Dedicated sections
expose new merchants, category movers, subscriptions, outliers, and `priceAlerts`. The overall **spending up/down** verdict is *not* an
insight card — it lives as subtext on the dashboard's Total-spend KPI tile (same-period
compare, §6).

---

## 8. Custom reports (`/custom`)

User-built line charts for ad-hoc comparisons, to answer "where should we spend
less?". Stored in `custom_reports` (`db/schema.ts`); all logic is pure in
`app/lib/custom-reports.ts`, CRUD in `app/actions/custom-reports.ts`.

- A **report** = ordered list of **lines (series)**. A line =
  `{ name, color, categoryIds[], merchantIds[] }` (stored as `jsonb`; IDs not
  names, so renames/merges follow automatically).
- **Line membership**: a transaction belongs to a line if its **effective
  category** is in `categoryIds` **OR** its merchant is in `merchantIds`, counted
  **at most once per line** — mixing a category with a merchant inside it never
  double-counts. Only purchases (`amount > 0`) are summed (payments already
  excluded by `loadEnriched`).
- **Range**: `1|2|3|6|12` months, `ytd` (Jan of the anchor year → anchor), or
  `all` (earliest month → anchor). Saved per report and changeable inline.
- **Real average & target tip**: the anchor (latest) month is treated as the
  in-progress "current month". Per line, **average** = mean of the *complete*
  (prior) months in the range; **target** = **median** of those months; the
  anchor month is shown as "so far". With no prior month (1M) the tip is omitted.
- **Save & pin**: reports are saved by name; **pinned** reports always render as
  charts on the page (no limit). Unpinned reports show in a compact list.
- **Where to cut**: per effective category, compares this (anchor) month against
  its own average over the prior 6 complete months; lists categories currently
  over their average, ranked by dollars over (`buildWhereToCut`).

Run after adding the table: `npm run db:push` (no seed change).

## 8b. Budget (`/budget`)

Answers one question: **"How much can I spend this month — excluding unavoidable bills — to finish
the calendar year at a chosen net (default 0)?"** Logic is pure in `app/lib/budget.ts`
(`computeBudget`, fed by `loadAllFlows()`); page is `app/budget/page.tsx`, client UI in
`app/components/BudgetPlanner.tsx`, server actions in `app/actions/budget.ts`. State lives in two
tables: `budget_settings` (singleton: `targetNet`, `periodMode`) and `budget_goals` (per-category
goal override, unique on `category_id`).

### The model (anchor = latest txn month; year = anchor's year; R = months anchor..Dec inclusive)
- **Expected monthly income `I`** = avg of the **last 3 complete months** of income *excluding
  Insurance* + the **trailing-12 complete-month** average of Insurance (Insurance is lumpy, so it's
  smoothed over a year per the owner's instruction).
- **Averages use complete months only** (the partial anchor month is excluded), so a half-finished
  month never drags an average down. `currentMonthActual` is the anchor month's spend so far.
- **completedBaseline** = net (income − spend) over the year's **completed** months (before anchor).
  Spend = Σ signed `expense` amounts, i.e. **net of refunds** (matches the Income page; payments
  and transfers are already excluded upstream).
- **ytdNet** = net over **all** year months incl. the partial anchor month — the familiar headline
  that matches the Income page (e.g. −$8,979.39 for Jan–Jun 2026).
- **Monthly cap `B`** = `I + (completedBaseline − targetNet) / R`. Using the *completed* baseline
  (not ytdNet) means the current month gets a fresh, non-double-counted budget. Exposed as
  `monthlyCap`.
- **Payment plans (§29)**: an instalment is a fixed commitment — it's a `plan` line in `F`, and it
  rides on its category's goal as a locked floor (`planned`; saved goals exclude it). Averages and
  suggestion bases leave instalments out.
- **Unavoidable total `F`** = `monthlyUnavoidable(anchor).total` (§8c) — the **anchor month's**
  fixed categories + projected bills + subscriptions, projected from history (actual once posted).
  This replaced the old "Σ averages of the fixed categories", so `F` is now month-specific and
  reflects the bills actually due (e.g. Water/Belair only in their months). The breakdown is shown
  in the "Unavoidable this month" card with a link to Settings.
- **Ideal discretionary spend this month `X`** = `B − F` — the page's headline number.
- **Projected year-end net** = `completedBaseline + R·(I − G)` where `G` = Σ all category goals;
  **on track** when projected ≥ target. `B`/`X`/`G`/projected recompute live on the client as the
  user drags the target or a goal (`F` is server-computed and constant across those drags).

### Fixed categories & AI suggestions
- `FIXED_CATEGORIES` = **Home** only — the sole always-fixed category (it consolidates Mortgage,
  Property Tax, Hydro, Water). Hydro & Water therefore have **no** projection rule (they would
  double-count against the fixed Home total). Every other unavoidable cost (Belair, Scholars,
  Koodo, subscriptions) is a per-merchant **projected bill** managed on Settings (§8c).
- **Suggestion basis** = each category's **last-2-month out-of-pocket average** (`avg2` =
  `netSpendOver(last 2 complete months) / 2`). Recent enough to track how you're spending now, but
  smoothed so one quiet month (no subscriptions billed) doesn't tank the goal, and it keeps lumpy
  annual charges (e.g. the April insurance premium) from inflating the fixed lines the way a full-year
  average did. `netSpendOver` nets same-category reimbursements (see the out-of-pocket note above) so
  a category like Dental reflects what you actually pay after insurance pays you back.
- **Initial goals** (`suggestGoals`, the default until the user edits a category) are **tiered** so
  the cut lands where it realistically can:
  - **fixed** cats (Home) = basis;
  - **`ESSENTIAL_CATEGORIES`** (Groceries, Transport, Health) = basis, **PROTECTED** — never
    haircut, because you can't decide to buy 26% less food to fit a target. Keep this list to
    incompressible *and* steady cats; lumpy ones like Dental/Cars are left out so a single big bill
    doesn't over-commit the cap;
  - **Travel and Investment default to ~$0** (no more flights/Airbnb this year, and "pause investing"
    is an explicit lever — Investment is an `expense` here, so it still counts toward net);
  - remaining **discretionary** cats = their basis, **proportionally haircut** so fixed + essentials
    + discretionary fit the monthly cap `B`. When discretionary alone can't absorb the gap the factor
    floors at 0 (every discretionary line → $0) and the plan reports **"behind"** rather than clawing
    the shortfall out of groceries.
- **Auto-adopt on month advance**: when the anchor month moves past `budgetedMonth`, the planner
  automatically sets every category to its suggestion (`suggestionsMap` in BudgetPlanner) as the new
  month's starting budget — already fit to the year-end net goal — which the owner can then tweak. The
  **Auto balance** button applies the same suggestions on demand.

  The page therefore opens already balanced to hit the target (or honestly flags that it can't).
- **Period toggle** (`periodMode`: `year` | `12mo`) switches which average (calendar-year vs
  trailing-12-month) drives the displayed averages and the suggestions across the page. The net
  target is always end-of-this-year.

Goal overrides persist per category (`saveGoal`); "Reset to suggested" deletes them (`resetGoals`).
A batch `saveAllGoals` upserts many overrides at once (used by Auto-balance and the seasonal
proposal). Run after adding the tables: `npm run db:push` (no seed change).

### Auto-balance (client, `computeAutoBalance`)
A button in the Category-goals card. Disabled when nothing is over budget (all green). It turns every
over-budget (red) category green while keeping `ΣG ≤ B` — which is *exactly* the year-end-net-goal
constraint, since `projected ≥ target ⟺ ΣG ≤ B`. Mechanics:
- **Day-of-month projection.** A red category can't un-spend, so its goal rises — but not merely to
  today's actual (that would read 100% used and go red again next week). It rises to the **projected
  month-end** spend via a run-rate extrapolation: `actual / fraction`, where `fraction = anchorAsOfDay
  / anchorDaysInMonth` (the latest txn day over the month length, the same data-driven "as of" day as
  §6). Early in the month this leaves realistic headroom; near month-end `fraction → 1` so the goal
  lands at ≈ the actual (100%). **Fixed** categories (Home) are lumpy bills and are **never**
  run-rated — their need is just what's committed/spent.
- **Funding priority.** The extra is **first** taken from the categories *doing better* — trimming the
  **cushion** (`goal − projected`) of flexible green lines proportionally, which keeps `ΣG` (and thus
  the projected year-end net) **untouched**. **Only** when that cushion can't cover the reds do we draw
  down the **projected year-end-net surplus** — letting `ΣG` rise toward the cap `B`. If the goals were
  already over `B`, the rebalance also pulls `ΣG` back down to `B`.
- Floor: a trimmed green never drops below its own **projected** month-end spend, so it can't go red.
- **Impossible** when even every flexible line trimmed to its projected spend plus commitments exceeds
  `B` (rebalancing would push the projected year-end net below the target); the UI then shows a warning
  naming the minimum achievable total and the overage, instead of rebalancing. The warning auto-clears
  once edits (e.g. raising the target) make rebalancing viable again.

### Non-budget categories
Financial / transfer-like expense categories — **CC Payment, Cash, Bank Fees** (`NON_BUDGET_CATEGORIES`)
— are excluded from the budgetable category list (goals, suggestions, proposal). They still count toward
net/spend via the un-categorized `spendOver` totals (an untracked card payment is the only signal of that
spending — see `bank-classify.ts` `cardPayment`), but you don't set a discretionary *goal* for "paying a
credit card", and a seasonal lift on them was producing nonsense lines. (Transfer is `kind:'neutral'`,
already excluded.)

### Seasonal proposal (`proposeSeasonal`, shown whenever there are budgetable categories)
A "new month" starting budget that respects the year-end goal. Per category it picks a *seasonal
average*, then fits all of them to `B` via `suggestGoals` (empty zero-list — the zeroing is already
baked into the chosen averages):
- **Groceries** → 3-month rolling average (tracks steadily rising prices); flagged when it moves >$15.
- **Everything else** → the same-calendar-month average across prior years (≤5), used when ≥2 prior
  years exist and the swing is material (≥10% **and** ≥$25; a normally-$0 category needs only the $25
  absolute move). This is what captures **summer camping (Travel), Kids summer/spring-break camp, and
  extra summer fuel (Transport)** — note a normally zero-defaulted category like **Travel can be
  lifted** by a strong seasonal signal here, unlike the regular suggestion.
- **Investment** stays a deliberate $0 lever (never lifted by history).
- Recurring/quarterly bills (Toronto Water) and weekly-mortgage "5-payment" months are handled by the
  unavoidable `F` projection (§8c), not here.
Each lifted line carries a human reason shown in a reasoning box; the table lists **every** budgetable
category (Regular→Proposed→Δ, biggest changes first, seasonal ones marked ●) so it reads as a full plan,
not a partial one. If a lift forced the pool haircut to trim other flexible lines, a note says so.
"Apply this proposal" batch-saves all lines as overrides.

### Auto-adopt on a new month (`commitMonthlyBudget`, `budget_settings.budgetedMonth`)
`budgetedMonth` (YYYY-MM, nullable) records the anchor month the proposal was last adopted for. On load
the client compares it to the anchor:
- **null** (first run) → just record the marker; existing goals are **not** touched.
- **marker < anchor** (month advanced) → adopt the seasonal proposal as the new starting budget
  (`commitMonthlyBudget(anchor, proposedGoals)`), show a one-time banner; the owner then adjusts.
- **marker == anchor** → nothing (so in-month manual edits are preserved).
The server action re-reads the marker before writing, so a double client fire is a no-op. Demo sessions
pass `autoPropose={false}` (never write). Run after the schema change: `npm run db:push`.

### Live year-end feedback (Category-goals card)
While dragging any goal/target slider, the card surfaces the year-end-net status without scrolling: a
pill badge ("Year-end close" yellow / "Year-end ✗" red) plus a ~1.5s coloured ring that flashes when
the status worsens. Thresholds: **red** when `projected < target`; **yellow** within
`max($500, 10%·|target|)` above the target.

## 8c. Projected bills, Settings & the dashboard Net-trajectory

Only the consolidated **Home** category (Mortgage, Property Tax, Hydro, Water) is always-fixed.
Every other unavoidable cost is a per-merchant **projected bill** the owner can't control but
that may not hit every month (Belair insurance, Scholars, Koodo). Modelled in `projection_rules`
(one row per merchant, unique
on `merchant_id`) + a `merchants.projection_dismissed` flag. All logic is pure in
`app/lib/projection.ts`; page `app/settings/page.tsx`, client UI `app/components/ProjectionSettings.tsx`,
server actions `app/actions/projection.ts`. Run after adding the table: `npm run db:push`.

### Rule fields & projection
- `cadence`: `monthly | quarterly | annual | periodic` (`periodic` = irregular gaps inferred from
  history). `amountMode`: `seasonal` (mean of that **calendar month** across years — Hydro
  winter≠summer), `average` (mean of recent occurrences), `last`, or `fixed` (`fixed_amount`).
- `projectedAmountForMonth(rule, all, ym)`: **actual replaces projection** — if the merchant has
  real spend in `ym`, that sum is used; else, if **due** that month (per cadence vs the merchant's
  historical occurrences) the amount is projected; else `0`.
- `monthlyUnavoidable(all, rules, ym, FIXED_CATEGORIES)`: the month's unavoidable spend = fixed
  categories (actual-or-average) + each **confirmed rule** + each **payment plan's instalment**
  for the month (`kind: 'plan'`, §29; skipped by the fixed-category sum so it's never counted
  twice). Subscriptions are **not** auto-included
  — per the owner's "auto-detect + manual confirm" choice they're surfaced as suggestions and added
  as rules. Drives `F` on the budget page and the dashboard widget's budget.

### Auto-detect (`suggestProjectionRules`)
Scans history for **bill-like** recurring merchants: posts ≤ ~1.5 txns per active month (so
supermarkets/restaurants — which the owner *controls* — are excluded), recurs across ≥ 2 months,
not a fixed category / already-ruled / dismissed / a financial category (`EXCLUDED_CATEGORIES` =
CC Payment, Investment, Cash, Bank Fees, Transfer). Infers cadence from occurrence gaps and
`amountMode` from amount variance (monthly + high variance ⇒ seasonal). Surfaced on Settings with
**Add** / **Dismiss** (dismiss sets `projection_dismissed`). Annual/rare bills seen in a single
month (e.g. Belair) can't be inferred, so Settings also has a **manual add** of any merchant.

### Dashboard "Where am I this month?" (discretionary pace)
On `/` (`app/components/PaceSummary.tsx`), scoped to the selected period. **Money left to
spend** = `(B − F) − cumulative discretionary spend`, burning toward $0, vs a straight **pace**
line (budget → 0 across the window). Discretionary spend **excludes** unavoidable merchants/
categories.
- **Three panels, no history.** The old day-by-day line chart was replaced: where you stood ten
  days ago is noise, and "below the pace line" was misread as "negative". Each panel restates the
  same as-of numbers a different way — **Speedometer** (burn rate vs even pace, 1× centred),
  **Runway** (today's `$/day` straight-lined to the date the money runs out), **Sentence** (plain
  English: what we can spend per day for the days left). Card footer keeps the "new since last
  report" charge list and the unavoidable-spend breakdown.
- **Pace % + three levels** (`pacePercent` in `app/lib/projection.ts`, shared with the push
  digest): headroom vs the pace line at the as-of point as a signed % of budget —
  `(remainingNow − paceNow) / budget`. `great` (green, ≥ 5% cushion) → "On pace ✓", `close`
  (amber/`--warning`, 0–5%) → "Cutting it close ⚠", `below` (red, negative) → "Behind pace ✗".
  Drives every panel's colour + status chip; colour is never alone — the ✓/⚠/✗ glyph ships with it.
- **Goal-funding rows are excluded** (`isSavingsMove` — synthetic `goal:…` rows written by
  `addContribution({ asExpense: true })`, §10b). They're `expense` flow so the 50/30/20 Savings
  bucket sees them, but they are money *moved into savings*, not discretionary consumption. The
  savings target is already carved out of `monthlyCap` upstream (`B = I + (baseline − target)/n`),
  so counting them here charged the same dollars twice: allocating a surplus flipped the widget to
  "overspending" (Jul 2026: $4,200 of allocations turned $296.75 left into −$3,903.25).
- **Pace line**: after day *d* of a `days`-long month you're allowed `d/days` of the budget, so
  `pace[d] = budget·(days − d)/days` — day 1 already grants one day's spend, and the line reaches
  $0 on the last day. (Same shape month-by-month: `budget·(n − 1 − i)/n`.)
- **As-of point** = the calendar, not the last transaction: today for the current month, the last
  day for a past month. A quiet stretch at month-end still counts as elapsed days.
- **Current / 1M / a single picked month** → **day-by-day** (`computeMonthBurndown`).
- **3M/6M/12M** → month-by-month over the window (`computePeriodBurndown`, budget = `(B−F)·months`).
- The budget reflects live `/budget` settings (target, goals), so editing the budget moves the widget.
- Only for the **in-progress calendar month**. A finished month gets the recap below instead.

### Dashboard "How did the month go?" (month recap)
When the picked month is before the current Toronto calendar month, `/` swaps the pace card for
`app/components/MonthRecapCard.tsx`. The live panels ("we can spend −$2,749 today", "money lasts
to Nov 17") make no sense for a closed month, and judging it with **today's** cap was wrong: B =
`I + (baseline − target)/monthsRemaining`, so in December the whole year's gap lands on one month
and every past month read as a red disaster even when it banked a surplus.
- **Plan as it stood that month** (`computeMonthRecap`, `app/lib/budget.ts`): `ytdBefore` = year
  net through the previous month, `neededNet = (target − ytdBefore)/monthsRemaining` (incl. that
  month), cap `B_m = I_m + (ytdBefore − target)/monthsRemaining` with `I_m` = `expectedIncome` as
  of that month (same formula as `computeBudget`'s I). Discretionary goal = `B_m − unavoidable_m`.
  Net uses the trajectory basis (refunds netted), so it can differ by a few dollars from the Income
  report's net bar (which ignores refunds).
- **Lead with progress.** Headline = what the month did for the year plus the streak: "Nov moved
  you $578 closer to $0, the 6th month in a row the year improved." `improvingStreak` counts
  consecutive months **in that calendar year**, ending with the picked one, whose net was > 0. A
  deficit month reads "Nov set the year back $X." Face: 😌 met the needed net · 🙂 improved but
  short · 😰 deficit.
- **Three cells, each coloured on its own:** **Surplus** (income − spend; green if ≥ 0, red
  otherwise). **Year target**: the big number is the progress ("$578 closer", green when the year
  net improved, red "further away" when it didn't). "Needed +$2,087 to stay on track · $1,508 to
  go" is the small line, the chip says On track / Improving, not on track yet / Lost ground, then
  "Year now −$3,595". No before→after delta: it always equals the month's net. **Discretionary**:
  spent vs that month's goal, "ran out <date>" from the actual cumulative crossing, top 3
  categories. Over-goal is amber if the month still had a surplus, red if it was a deficit.
- **Category tiles** (the grid above the card): for a finished month each tile's bar measures the
  category against **its own 12-month average** (`categoryAverages`: out-of-pocket spend over the
  12 months before, divided by the months that have data), labelled "12-mo avg". Colours are
  relative to normal: green ≤ 100%, amber ≤ 125%, red > 125%; text reads "$X above/below avg".
  Today's budget goals made nearly every tile red on a past month.
- No "new since last report" link: that list is always the last few days, not the picked month.

### "Current" period
The dashboard period selector adds **Current** (`?period=current`) — the in-progress anchor month
from day 1 — and **defaults to it** when no period is chosen (`app/lib/params.ts`,
`PeriodSelector` `showCurrent`). It scopes the page like picking that exact month, and the widget
renders day-by-day.

### Dashboard "Net trajectory (Year)" — "At this pace"
`app/components/NetBudgetTrajectory.tsx`. The red line is the year's **cumulative** net Jan→anchor;
the last point is the **in-progress month**, labelled "Current net (month in progress)".
- **Pace excludes the in-progress month, and averages the last up-to-3 completed months.** Early in
  a month income has posted but most spending hasn't, so a partial month reads as a large surplus:
  extrapolating it claimed "net $0 by Aug 2026" in mid-Jul 2026 off a `-$3,533` July that closed at
  `-$8,047`. A single completed month is also too swingy (one heavy-bill month moves the crossing by
  years), hence the 3-month mean. The badge names the window (`At this pace (3-mo avg)`).
- **Goal money moved back into net counts at face value, never in the pace.** `goalReturnsIn`
  (`app/lib/budget.ts`) = synthetic (`goal:…`) income in the **`Goal Spend`** category — what
  "Move money → Net-Zero" writes (also a goal Spend left in the default bucket). It's a known
  one-off lump, so: (1) each pace month's delta subtracts that month's returns, and (2) the
  projection starts from the last closed month **plus** the open month's returns. "Pay with goal"
  rows use the purchase's category and are not counted. Before this, moving $3,054 Travel →
  Net-Zero on Dec 3 2026 lifted the headline to −$623 while the badge still read "net $0 by Jun
  2027" off November's −$3,595; now it reads Dec 2026 (−$541 left vs a $573/mo pace).
- The dashed projection ray therefore starts at the **last completed** month's dot, not the live
  one (bending at the open month when goal money was returned in it). Before any month has closed (January) there's no pace: the badge reads "too early to project".
- **The in-progress point is drawn as in-progress**: dashed + faded final segment, hollow dot, a
  "… so far" value label, a legend note, and a sub-line under the headline reading
  `Aug 2026 so far −$682 · day 5 of 31` (`asOfDay` / `daysInMonth` = `budget.anchorAsOfDay` /
  `anchorDaysInMonth`). Because the line is **cumulative**, a part-month always drags the last dot
  below the closed month behind it — spending posts daily, paycheques land mid/end month — so a
  month that will finish in surplus still reads as a dip on day 5. Without this the owner reads
  "August is worse than July" off five days of data.
- Same math as `projectNetZeroDate` (§ monthly report) — keep the two in sync.
- The other dashed line is the **required path** to the Dec 31 target (slope
  `(targetNet − completedBaseline)/monthsRemaining`); it is unrelated to pace and gets steeper as the
  year runs out, so the required monthly amount rises even when nothing else changed.

## 8d. 50/30/20 rule (dashboard card)

A dashboard card comparing the **Needs / Wants / Savings** split to the classic 50/30/20 targets,
scoped to the **selected period** (same window as the rest of the Overview). Logic is pure in
`app/lib/fifty-thirty-twenty.ts` (`computeBudgetRule`, fed by `loadAllFlows()`); the card body is
`app/components/charts/BudgetRuleChart.tsx` (reuses `Donut`). Each expense category carries a
`bucket` (`needs` | `wants` | `savings` | `none`) on the `categories` table, seeded with defaults
(see `app/lib/seed-data.ts`) and **editable per category** on `/categories`.

- **Income base** = income-flow rows whose **category kind = `income`** only (Salary, Family
  Support, Benefits, Tax Refund, Interest, Other Income).
- **Reimbursements:** an income-flow row filed under an **expense-kind** category (e.g. dental
  insurance under `Dental`) is a reimbursement — it **nets against that category**, never income.
  This also drives the **Dental coverage** flag: `reimbursed / expense`, warned when **< 80%**.
- **Per-category net** = Σ expense amounts + Σ income (reimbursement) amounts; each category
  contributes `max(0, net)` to its bucket (an over-reimbursed category can't go negative).
- **Extra mortgage → Savings:** the voluntary extra mortgage prepayment (`isExtraMortgagePayment`,
  `app/lib/mortgage.ts`) is moved out of Needs and counted as **Savings** (principal paydown builds
  equity). The contractual mortgage payment stays in Needs.
- **Savings** = the `Investment`-bucket category net (covers `asExpense`/outbound-review goal
  deposits, since both create an `Investment` expense) **+** the extra mortgage principal **+**
  savings-goal contributions that land in no flow (`loadManualSavingsContributions`): those with
  **no backing transaction**, plus those backed by a **`transfer`-flow transaction** (a contribution
  tagged onto a "neutral"/better-interest move, e.g. an Insurance sinking fund parked in a
  high-interest account — flow `transfer` so it's not in any bucket and never hits `Investment`).
  Contributions backed by an `Investment` expense are excluded here to avoid double-counting.
- Each bucket shows actual % of income, the target (50/30/20) and the signed difference (points +
  dollars). Run after the schema change: `npm run db:push` and re-run `npm run db:seed` to backfill
  bucket defaults (the seed only fills buckets still set to `none`, never clobbering owner edits).
- **Drill-down:** each bucket label links to `/transactions?bucket=<key>&month=<anchor>`, which
  filters the activity list with `bucketForTxn` (`app/lib/fifty-thirty-twenty.ts`) — the per-row
  mirror of the aggregation above, so the **same** reclassifications apply (extra mortgage shows
  under Savings, not Needs; reimbursements stay with their category's bucket; income/transfers are
  excluded). `bucketForTxn` and `computeBudgetRule` must stay in sync. The clamp (`max(0, net)`) and
  manual (txn-less) contributions are aggregate-only, so a drilled list may not sum to the headline
  figure in an over-reimbursed month or when manual savings exist.

## 9. Income page (`/income`)

Answers "are we ahead or behind, and which way is it trending?" Logic is pure in
`app/lib/income.ts` (`buildIncome`), fed by `loadAllFlows()`; the page is
`app/income/page.tsx`, charts in `app/components/IncomeCharts.tsx`.

- **Lines**: per-source income (self salary = Tangerine BGRS/Sirva, partner salary = Scotia
  payroll, Family, Insurance, Benefits, Other) + a bold **Total income** + a single dashed
  **Spending** line. Self/partner labels come from `SELF_NAME`/`PARTNER_NAME` in `.env.local`
  (privacy: never hardcoded). `incomeSourceOf()` maps (category, source) → line.
- **Net per month** = income − spending, drawn as a diverging bar chart (green ahead / red
  behind). KPIs: total income, total spend, net, **savings rate** (net/income), **best** and
  **worst** month (by net, over complete months), avg income/spend per month.
- **Nothing is averaged.** Net is income − spending exactly as posted. Biweekly pay means 26 cheques
  a year, so a few months bank **3** and run high while their neighbours run low; those months are
  tagged **3×** on the bar (hover shows "3 paycheques") rather than having their figure adjusted.
  `paySources` detects paycheque merchants structurally (income rows are largely uncategorised):
  median gap **6–16 days**, amount **CV ≤ 0.35**, **≥ 6** deposits; same-day deposits merge (one split
  direct deposit = one payday) and deposits **< 50%** of the source's typical cheque are dropped as
  strays (an employer's $27 adjustment would otherwise fake a payday). On real data this selects
  exactly the two payroll sources. The same detection feeds `paydayContext` → the surplus prompt's
  "on 2 paycheques" figure (§10b).
- **Filters** (URL-driven, server recomputes): range (`1|2|3|6|12|ytd|all`, reusing
  `monthsForRange`), account (Both / Tangerine / Scotia), exclude-special. Line visibility is
  local UI state.
- **Common-start clamp**: when viewing both accounts, the lower bound is the first month both
  accounts have data (≈ 2024-06, the oldest Scotia month) so Tangerine-only history doesn't
  skew the Net.

## 10. Goals (`/goals`)

The owner moves money to investment/savings accounts (mostly Scotia → iTrade) for different
reasons that used to all collapse into one `Investment` expense. Goals let the owner say what a
transfer was *for*, track progress to a target, and handle market-valued and mortgage goals. The
**Goals** tab is 2nd in the nav. Page `app/goals/page.tsx`, client UI
`app/components/GoalsManager.tsx`, server actions + loaders `app/actions/goals.ts`, pure math in
`app/lib/goals.ts` (savings value/progress/sparkline) and `app/lib/mortgage.ts` (payoff projection).

### Tables (`db/schema.ts`)
- **`goals`** — `kind: 'savings' | 'mortgage' | 'netzero'`, `name, emoji, color, sortOrder, archived,
  notify`, optional `targetAmount` / `targetDate`, mortgage-only `annualRate`, and savings-only
  **`autoContribute`** (a fixed monthly amount for the surplus prompt — §10b).
- **`goal_entries`** — the ledger driving a goal's value: `contribution` (money in; signed
  `amount`; `transactionId` set when it came from a real transfer, null for a manual "extra"
  deposit), `adjustment` (savings market reconcile; `amount` = signed delta so the running Σ
  equals the new value), `balance` (mortgage only; `amount` = the absolute statement balance), and
  **`transfer`** (a rebalance between goals — signed, no `transactionId`; moves value but is **not**
  new savings — see below). `spentOnTransactionId` marks a withdrawal that paid a **specific
  purchase** (§10b "Pay with goal"): `transactionId` is the synthetic offsetting income row,
  `spentOnTransactionId` is the purchase itself (cascade-deleted with it).
- **`goal_transfers`** — records money moved between two savings goals so the "owed back" figure can
  be computed. `fromGoalId` (lender/source), `toGoalId` (borrower/dest), `amount`, and
  **`kind: 'transfer' | 'borrow' | 'repay'`** (`transfer` = permanent rebalance, `borrow` = creates a
  debt owed back to the lender, `repay` = settles a borrow). Each row is mirrored by two
  `goal_entries` (kind `transfer`): −amount on the source, +amount on the destination.
- **`transfer_reviews`** — the dashboard prompt queue (`pending|resolved|dismissed`, unique on
  `transactionId`, optional `suggestedGoalId`, **`direction: 'out' | 'in'`** — outbound money moving
  to investments vs inbound money returning from them).

A **savings** goal's value = Σ contribution+adjustment+transfer amounts (a `contribution` may be
**negative** — a goal "spend", see below). Budget/analytics impact is carried **only** by the
underlying transaction's `flow`, so goal contributions never double-count.

### Target-date pace math (`contributionPace` / `targetPace`, `app/lib/goals.ts`)
The learned **contribution pace** = Σ positive contributions over the span of *completed* months
(first contribution month → the month before the in-progress anchor) ÷ that span; needs ≥2 completed
months, else null (the card says an estimate appears later). It drives both the **"On pace for"**
finish-date estimate (`projectedCompletionYm`, any goal with a target amount) and, for goals with
**both** `targetAmount` and `targetDate`, the **`targetPace`** figures on the card — the same
treatment as the mortgage: an **On pace ✓ / Behind pace** badge (pace vs needed; hidden while pace is
null), **Needed** = remaining ÷ whole months left to the target month (`$X/mo`; a past/current-month
target date shows the full remaining gap and is always Behind pace), and **Your pace** = the learned
$/mo. Null once the target is reached. The "needed/mo" figure is intended to feed auto-contribute
defaults (§10b).

**Never net the pace against the need.** For goals funded by the surplus prompt, the learned pace
*is* those allocations, so "needed − pace = top-up" counts the same dollars twice and understates
what to contribute. The dashboard **Goals summary** therefore shows the full `neededPerMonth`
(`$700/mo for 9 months to hit target`); the Goals page shows **Needed** and **Your pace** as two
separate stats so they can be compared without being confused. (Insurance, Jul 2026: $7,000 by
Apr 2027 with $700 saved → $700/mo needed. The old netted line showed **$469.02**, which over the
9 remaining months would have landed ~$2,000 short.)

### Transfers & borrows between goals (`transferBetweenGoals` / `repayGoalBorrow`, `app/actions/goals.ts`)
The owner can move money from one savings goal to another (e.g. Trip → Insurance) from the goal
card's **Move money** panel. A plain **transfer** just rebalances; ticking **Borrow** records a debt
so the lender goal shows **"Owed back $X"** and the borrower shows **"Owes $X"**. Settle it later with
the explicit **Repay** action (borrower → lender, capped at both the borrower's value and the amount
owed). Outstanding owed to a lender L = Σ `borrow`[from=L] − Σ `repay`[to=L]; the per-lender breakdown
(`GoalView.owesTo`) drives the Repay picker. Transfers/borrows/repays create **no transaction** (the
money already left net when first contributed), so they never touch the budget/analytics/net, are
**not** counted as new savings in 50/30/20 (excluded from `loadManualSavingsContributions`,
`totalContributed`, and "invested this month" because they use the new `transfer` entry kind), and
**never fire notifications** (the move actions skip `notifyGoalChange`).

### Spending from a goal (the goal as a purpose-built savings account)
A savings goal you funded (each contribution counted as an Investment **expense**, so the money already
left your net) can later be **spent** for its purpose. Spending records the amount as **income** so it
offsets the real purchase and net stays correct over the full lifecycle (e.g. save $3k to "Travel" as
expense → buy a $5k flight, a real expense → spend $3k from the goal as income → the trip nets −$5k, no
double count). Two entry points (`asIncome` / inbound review create an `income`-flow transaction in the
new **`Goal Spend`** income category, so it shows on the Income page as its own line):
- **Manual "Spend"** (`spendFromGoal`, the goal card) — reduces the goal via a **negative**
  `contribution` (capped at the goal's value) and, when "count as income" is on (default), inserts the
  offsetting `Goal Spend` income transaction. Use it when you paid by card and no bank transfer will be
  imported. `totalContributed` still counts positive contributions only, so withdrawals don't inflate it.
- **"Pay with goal" on an Activity row** (`payTransactionFromGoal`) — the shortcut over the
  above: pick a goal on an expense row and it books the spend with the **purchase's own amount,
  date and category**. Dating it to the purchase (not today) is what makes paying for a **past
  month's** expense net out *in that month*. Only real expenses qualify (no income/transfer rows,
  no card payments, no `goal:…` rows — that would loop the ledger). Repeat calls **split one
  purchase across goals**: each is capped at the purchase's still-unpaid remainder *and* at the
  goal's value. The link is stored on `goal_entries.spent_on_transaction_id` (the row's `◆ goal`
  badge), and `undoGoalPayment` deletes the entry **and** its offsetting income row together.
- **Goal spending log** (`loadGoalSpendLog` → `<Card title="Goal spending">` on `/accounts`) —
  every withdrawal across all goals, newest first, with the purchase it paid for; filter by goal
  or free text. This is the "where did my goal money go" answer. Per goal, the card's
  **"◆ Paid with this (n)"** link opens `/transactions?goal=<id>` — the Activity page filtered to
  the purchases that goal paid for. That filter **overrides the period selector** (it hides it):
  goal spending spans arbitrary months, so scoping it to one month would usually show nothing.
  The Activity filter bar also carries a **goal dropdown** (only when some goal has paid for
  something) listing each goal with its purchase count; it defaults to **"◆ All goals"** = no goal
  filter, and switching navigates rather than filtering client-side.
- **Inbound transfer review** — when the real money lands (see below).

### Import hook (`app/actions/import.ts` → `createTransferReviews` / `createWithdrawalReviews` / `createInboundReviews`)
After each import, amount rules run **first** (`applyAmountRules`): any transaction matching a
remembered merchant+amount (§3) is considered already decided and is skipped by the
**withdrawal** and **inbound** queues below. It is **not** skipped by the transfer queue — an
amount rule remembers a category and a note, not which goal the money went to, so the recurring
**$900** iTrade transfer is prompted every month. Then:
- **Outbound** (`createTransferReviews`, `direction='out'`): every newly-inserted Scotia transfer the
  classifier routed to the **`Investment (iTrade)`** payee (the recurring **$900** and any other
  blank-sub customer transfer — `classifyScotia`) gets a `pending` review. `suggestedGoalId` is
  learned: the goal most often tagged on a prior transfer of the same rounded amount.
  Extra mortgage top-ups (`Mb-Transfer`) auto-classify to Home / Mortgage with **no** prompt
  **unless** the amount is outsized — more than **2×** the median of the last **6** extras
  (`outsizedMortgageExtras`), or there is no history yet. A top-up **matching the card's
  "Extra needed" figure** (within **5%**, `MORTGAGE_SUGGESTION_TOLERANCE`, measured against
  `suggestedMortgageExtra` computed as of *before* the import) is **never** reviewed, whatever
  the history says — paying exactly what the app asked for needs no confirmation. Other outsized
  top-ups get a review pre-set to
  "Extra mortgage"; choosing "Count as expense" / "Don't count" moves the transaction **off**
  the Mortgage payee to `Investment (iTrade)` so the payoff projection stops counting it.
- **Outbound withdrawals** (`createWithdrawalReviews`, `direction='out'`): every newly-inserted
  *unidentified* bank outflow — the catch-all `AMBIGUOUS_OUTBOUND_MERCHANTS` (**E-Transfer Out**,
  **Bank Withdrawal**, **Cheque Withdrawal**) — also gets a `pending` review. This is the **debit leg of
  an internal Tangerine↔Scotia transfer**, which the classifier otherwise leaves as a spurious
  `Other`/wants expense (polluting spend analytics *and* the runway burn). Recognized expenses (Koodo,
  Highway 407, …) never use these labels, so they aren't queued. When the outflow was in fact ordinary
  spending (an e-transfer to a person, cash for a kid's activity), **Real expense** below files it under
  the right category instead — "Count as expense" is for investment moves and would wrongly rewrite the
  row to the `Investment` category on the `Investment (iTrade)` payee.
- **Inbound** (`createInboundReviews`, `direction='in'`): every newly-inserted **unknown deposit** (the
  `Other Deposit` fallback merchant — recognized income like salary/benefits/insurance is already
  classified and never lands here) gets a `pending` review. These are the ambiguous credits — e.g. money
  pulled back from the investment account — the owner labels (default classification stays Other Income
  until resolved).

Both are idempotent (`transactionId` is unique).

### Dashboard prompt (`app/components/TransferReview.tsx`)
Pending reviews render a prominent `--warning` card at the **top** of the dashboard until resolved.
Treatments depend on `direction` (`resolveTransferReview`):
- **Outbound** (money to investments): **Count as expense** (default — keep `flow=expense`, category
  `Investment`) · **Real expense** (it wasn't an investment move at all — an e-transfer to a person, a
  cash withdrawal: keeps the merchant and `flow=expense`, and files the row under the **category the
  owner picks** from the expense list, with an optional free-text **note** ("pizza at a friend's house")
  saved to `transactions.note`; no goal allocation, Confirm stays disabled until a category is chosen) · **Internal transfer** (moved between the owner's own accounts → `flow=transfer`,
  category `Transfer`) · **Don't count** (better-interest move → `flow=transfer`, category `Transfer`;
  leaves analytics) · **Extra mortgage** (not a goal → recategorize to Home / `Mortgage`) · **Leave
  as-is** (dismiss). The two counting options allocate the amount across one or more savings goals,
  **growing** them (positive contributions).
- **Inbound** (money returning): **Spend from a goal** (default — keep `flow=income`, category
  `Goal Spend`; allocate the amount to **reduce** one or more savings goals — negative contributions) ·
  **Internal transfer** (moved between the owner's own accounts → `flow=transfer`, category `Transfer`) ·
  **Other income** (keep `flow=income`, category `Other Income`, not tied to a goal) · **Don't count**
  (an investment move we don't track → `flow=transfer`, category `Transfer`) · **Leave as-is** (dismiss).
- **Internal transfer** (the shared `transfer` treatment): handles **both legs** of a bank-to-bank move
  (e.g. Tangerine → Scotia). Each leg is set to `flow=transfer` so it's excluded from spend, the Income
  page, the runway burn, and the safe-to-move schedule — while the **Emergency Fund still moves each
  account's balance** (it queries every bank row regardless of flow, §12). Net fund total is unchanged;
  legs that import on different days reconcile once both are in.

Allocations split a single transfer across goals; the shared sign helper grows (out) or reduces (in)
each tagged goal.

### Mortgage goal (auto-created, smart projection)
Bootstrapped on first `/goals` load from `.env.local` (privacy — never committed): **`OWNER_BIRTHDATE`**
(e.g. `1981-09-05`) and **`MORTGAGE_START_BALANCE`** (e.g. `176702.19`); target = the month the owner
turns **50**. `projectMortgage` walks the real Home/`Mortgage` payments month-by-month
(`b = b·(1+r/12) − payment`). Those payments are **split by description**: the contractual
**regular** payment ("mortgage payment") vs the voluntary **extra** prepayment (the "customer
transfer" top-ups). The card surfaces them separately and, crucially, the **"Extra needed"** figure
is just the prepayment required *on top of the regular payment* (`requiredMonthly − regularPayment`),
not the total — so the owner sees exactly what to set their extra payment to. The card also shows
**"Extra this month"** — `projectMortgage.extraThisMonth`, the *actual* extra paid in the anchor
month (not the completed-months average), so a fresh prepayment is visible before the month
completes. Below the stats it shows the **last prepayment** — `projectMortgage.lastExtra`, the date
and amount of the most recent extra top-up (amounts on the same day summed), tinted green with
"Prepaid this month" once one lands in the anchor month and amber ("Nothing extra yet this month")
until then — so the owner can tell at a glance whether they already paid, without opening
transactions. `lastExtra` comes from `mortgageExtras` (individual txn dates), the day-level sibling
of the month-level `mortgagePayments`. Because extra principal is money the owner deliberately moves toward this goal, it also
counts as a **contribution to Mortgage Freedom in the Goals hero** ("invested this/last month" and
the per-goal breakdown, `loadGoalsData`): the hero reads the same `mortgagePayments` split, keyed by
txn month. It only drives that motivational display — the projected balance already reflects the
payment, so nothing double-counts. The chart shows the
balance line vs a straight **pace** line to $0 by 50, an on-track/behind badge, and (when behind) the
extra bump to add. "Update balance" records a
`balance` entry and **back-solves the implied annual rate** (`inferRate`, bisection) from the prior
snapshot + payments since, sharpening the next projection.

**Automated Scotia sync (`sync/adapters/scotia.ts`).** The daily Scotia run also scrapes two mortgage
figures off the logged-in account pages and POSTs them to `POST /api/ingest-mortgage`
(token-authed, same bearer as `/api/ingest`):
- **Balance** — read from the my-accounts summary each run (before the CSV export navigates away),
  anchored on the stable `data-bc="…ScotiaMortgage"` attribute / the screen-reader "balance is CA$…"
  label (never the hashed styled-component classes). `ingestMortgageBalance` is **idempotent per day**
  (updates today's `balance` snapshot in place) and only re-infers the rate / notifies when the balance
  actually moves. If a run exports the CSV but the balance scrape comes up empty, the dashboard shows a
  soft warning (the newest snapshot lags `sync_runs.scotia.lastSuccessAt`).
- **Interest rate** — read **once a month** (self-throttled via a marker in the profile dir), from the
  mortgage account page's "Interest rate" info line. `setMortgageRate` writes `goals.annualRate`
  directly; the **real posted rate OVERRIDES the `inferRate` back-solve** (it's authoritative). The
  monthly marker is stamped only on a *successful* read, so a failed scrape **retries every daily run
  until it works**. Each success also stamps `goals.rateCheckedAt` (even when the value is unchanged) —
  a heartbeat the dashboard reads to warn when the rate scrape has been failing (`rateCheckedAt` older
  than ~5 weeks, or never, while Scotia otherwise syncs OK). Parsers (`parseScotiaMortgageBalance`,
  `parseScotiaMortgageRate`) are pure and shared with the app's manual paste box.

### Net-zero recovery goal (`kind = 'netzero'`)
A persistent, **multi-year** tracker for "get the year's net back to zero", distinct from the
`/budget` planner (which is forward-looking and resets each year with no memory of shortfalls).
Its **value = cumulative net (income − spend) from its start year through the anchor month**, using
the same definition as the Income/Budget `ytdNet` (`netOverRange` in `app/actions/goals.ts`:
income-flow summed, expenses summed net of refunds, payments/transfers excluded). Negative = still
in the red. Because it's cumulative, the **Dec 31 → Jan 1 rollover is automatic** — a year-end
deficit simply carries into next year's running total (the card shows "this year net" + "carried
over").
- **Start:** the owner creates it via a dashboard-of-goals CTA that appears only when the current
  calendar year's net is negative and no net-zero goal exists yet (`suggestNetZero`). Tracking
  starts Jan 1 of the anchor year (stored in `targetDate`).
- **Reconcile** (`reconcileNetZeroGoals`, run on every import and Goals-page load, idempotent):
  value ≥ 0 → **congratulate via push + auto-archive**; an archived goal whose *current* year has
  slipped negative again → **auto-revive**, re-anchoring the start to this year (last year's debt was
  cleared). So it self-manages forever after the first creation.
- The value is computed, not from `goal_entries` — there's no Add money / Adjust; the card is
  read-only with a link to `/budget` to plan the gap.
- **Moving money back to net-zero** (e.g. you over-funded Insurance and want to undo it): the
  net-zero goal appears as a destination in a savings goal's "Move money" panel. Since net-zero has
  no balance, `transferBetweenGoals` detects a `netzero` destination and instead spends the source
  back out via `spendFromGoal({ asIncome: true })` — a synthetic income (the mirror of §10b's
  synthetic expense) that raises net and thus moves net-zero toward zero. No `goal_transfers` row,
  no borrow option (net-zero isn't owed back). Because it's a **negative `contribution`** entry (not a
  `transfer`), a same-month move-back **nets against "invested this month"** — the Goals hero and the
  per-goal breakdown drop by the amount returned (the monthly figure sums signed contributions, so
  withdrawals in the same calendar month cancel the matching inflow).

### Goals hero — any month, itemized
The "invested in <month>" hero (`GoalsMonthHero`) defaults to the **current calendar month**,
rendered from `loadGoalsData`'s `monthStats`/`contributedThisMonth` with no extra query. Stepping
to another month (arrows, month input, "This month") calls `loadGoalMonth(ym)`, which recomputes
the same figure on the same basis — signed `contribution` entries on `savings`/`mortgage` goals
keyed by `occurredAt`, plus extra mortgage principal keyed by txn month (§10) — for that month, its
previous month (the "vs" delta), and a per-goal split. "See contributions" lists every row behind
the figure: date, goal, note (the raw description for extra-principal transactions), signed amount.
Withdrawals appear as negatives, so the list always sums to the headline figure.

**Net-Zero counts too.** Net-Zero has no `goal_entries` — the surplus prompt carves the savings
slices and Net-Zero takes the *remainder*, so its funding for a month is exactly that month's net
after those carves (`netOverRange(flows, ym, ym)`). The hero adds that figure to the month total
and lists it as one row ("Month net after goal allocations"), in both `loadGoalsData`'s current
month and `loadGoalMonth`'s picked month, so the breakdown accounts for every dollar. A negative
month shows negative: it pushed Net-Zero further into the red. No double counting — the carved
contributions are synthetic expenses that already reduced the month's net.

### Notifications (immediate, per goal)
When a goal with `notify` on changes value (`addContribution`, `spendFromGoal`, `adjustValue`,
`updateMortgageBalance`, or a `resolveTransferReview` allocation), an immediate Web Push fires via
`sendPushToAll` (reusing the digest's subscriptions) showing the new value + signed %/$ delta;
mortgage uses a ⬇ "closer to payoff" framing. No new endpoint or table.

Run after pulling this change: `npm run db:push` (adds `goals`, `goal_entries`, `transfer_reviews`).
The goal-spend feature adds `transfer_reviews.direction` and a `Goal Spend` income category — rerun
`npm run db:push && npm run db:seed`. The auto-contribute & transfers feature adds
`goals.autoContribute`, the `goal_entries` `transfer` kind, and the `goal_transfers` table — run
`npm run db:push` (no seed change).

## 10c. Gift cards — stored value (`kind = 'giftcard'`)

Buying an Amazon gift card on the Amex (for the cash back) is **not** spending on Amazon. It moves
money into a balance that gets consumed later, at the till, with **no card record at all** — the
purchase never enters the system. So a gift card is its own goal kind: a balance you spend *down*,
not savings you build *up*.

> Why not planned splits (§22)? Those carve a slice off a **future imported
> bill** and move it to a goal. A gift card produces no future bill — its use is invisible — so
> there is nothing to split. That is the whole reason this kind exists.

**Two halves, booked separately** (`app/actions/goals.ts`, gift-card section):
- **Load** (`loadGiftCard`, Activity row → **🎁 Load gift card**) — the real card charge is flipped
  to `flow = 'transfer'` so it leaves spend analytics, and the same amount is credited to the card's
  ledger as a positive `contribution` carrying `transaction_id`. The transaction's **category is
  left untouched** (unlike `setTxnFlow`, which rewrites it to `Transfer`) so the undo is lossless.
  The whole charge moves — split the row first (§4) if only part of it bought stored value.
  Idempotent per (card, transaction); `undoGiftCardLoad` removes the entry and puts the row back to
  `expense`.
- **Spend** (`spendFromGiftCard`, card → **Log a purchase**) — nothing was imported, so this
  **creates** the expense: a `source: 'manual'` expense transaction (`external_id`
  `goal:<id>:giftspend:<uuid>`) under the payee and category you pick, dated when you used the card,
  plus a **negative** `contribution`. Capped at the remaining balance. Manual rows belong to no bank
  account, so balances, the cashflow schedule and per-account filters drop them structurally, while
  the category analytics see the real purchase.

Net effect: the month you buy the card is **neutral**, and the months you use it carry the spending,
categorised properly. Nothing is counted twice.

**Funded from a savings goal** (optional, both spend paths). A card says *where the money sat*, not
*what it was for*. Picking a **Paid from** goal on a gift-card spend also releases that amount from
the envelope: `spendFromGiftCard` calls `spendFromGoal` with `spentOnTransactionId` = the new
expense, so it books the same negative contribution + offsetting income row as any "Pay with goal",
capped at what the goal holds, and `undoGoalPayment` unwinds it identically. Camping gear bought on
an Amazon card comes out of **Camping**; the month nets to zero because the money was already
recognised when it landed in the goal. Left empty (**the default**) it is an ordinary expense.
Note this cannot go through `payTransactionFromGoal` — that refuses `goal:` external ids to stop the
ledger looping — hence the direct call: a `giftspend` row is a real purchase, not goal bookkeeping.

**Catching up in one go** (card → **Set balance**). Logging every till receipt is unrealistic, so the
gift-card balance panel treats the **drop** since the last reading as spending by default: type the
balance the retailer now shows and it books **one** expense for the difference — same
`spendFromGiftCard` call as "Log a purchase", one lump — under the payee and category you pick
(pre-selected to **Shopping** when such a category exists), noted `multiple items` unless you say
what it was. "$400 left, so $100 went to Shopping" needs one entry, not five.
Untick **log the difference as spending** to get the old behaviour — a plain `adjustValue`
correction with no expense, for when the balance was simply *wrong* rather than *spent*. A balance
that went **up** is always an adjustment (nothing was consumed); use **Add money** for a real top-up.

**Deliberate exclusions.** A gift card is money already gone, not money put aside, so it is never
savings: it is left out of `savingsGoalIds` ("invested this/last month", the Goals hero, the
50/30/20 savings count, `monthReport`/`yearReport` tracked goals), out of the **"Pay with goal"**
picker (`loadGoalPickerItems` is `kind = 'savings'` only), out of goal **transfers/borrows**, out of
the surplus allocation and out of planned splits. `addContribution` on a card never books an expense
(the money left when the card was bought), and `adjustValue` is allowed — use **Set balance** to
reconcile against what the retailer actually shows.

No migration: `goals.kind` is a `text` column, so `npm run db:push` is enough (nothing to seed).

## 10b. Monthly surplus allocation ("give every dollar a job")

A dashboard prompt (`app/components/SurplusAllocation.tsx`, rendered from `app/page.tsx` next to
the transfer-review prompt) that appears after a month closes net-positive and lets the owner split
that surplus across goals **in dollars**. Pure helpers in `app/lib/surplus.ts`; server layer in
`app/actions/surplus.ts`; one marker table `month_allocations` (`db/schema.ts`). The UI works in
dollars but stores/validates **fractional percents** of the month's net (`month_allocations.percents`):
the client converts its dollar sliders to `amount/net·100` on confirm, which round-trips back to the
exact dollars via `allocationAmounts` (`net·pct/100`, `round2`) — so an auto rule like $700 lands
exactly. Net-Zero is the implicit remainder.

### When it fires — one day early
The prompt appears on the **last calendar day** of the month, not the 1st. By that day the owner
knows what's left to spend, so they're ready to move the money. Mechanically: the in-progress
`anchor` month is normally excluded (`ym < anchor`), but `completedNetPositiveMonths(flows, anchor,
minMonth, todayIso)` also admits `ym === anchor` when `isLastDayOfMonth(anchor, todayIso)`
(`app/lib/surplus.ts`). `validatedMonth` in `app/actions/surplus.ts` applies the same rule on the
write path, so a month can never be allocated earlier than its final day. Local date, not UTC.
While that prompt is up, the "Available to give a job" card for the same month is hidden so the
surplus isn't shown twice with two different asks.

### The accounting principle (why it works the way it does)
- **Net-Zero is the implicit remainder, never an explicit share.** Net-Zero's value **is** the
  year's cumulative net (§10), so a positive month already reduces it with no action. Allocating any
  % to Net-Zero = *do nothing*. The box shows Net-Zero as the auto-computed remainder (`100 − Σ`).
- **Carving a slice to another goal must reduce net**, or it double-counts against Net-Zero. So each
  carved slice is recorded via `addContribution({ asExpense: true })` (§10) — a synthetic
  `Investment`/Savings contribution booked to the dedicated **`Goal Funding`** payee (not the real
  `Investment (iTrade)` payee, whose history must stay bank-imports only; the withdrawal mirror is
  `Goal Withdrawal`) (externalId `goal:…`, excluded from the Emergency Fund, counted
  as Savings in 50/30/20). It lowers the month's net by exactly the carved amount, leaving the rest
  to keep paying down the deficit. A +$2,000 month split 80/10/10 → **no write** for the $1,600
  Net-Zero share + two **$200** Investment/Savings contributions. Total wealth position unchanged.
- **Goal money moved to Net-Zero is not surplus.** The prompt's surplus is `surplusNet` (`app/lib/surplus.ts`)
  = the month's net **minus** `goalReturnsIn` (§10 trajectory: synthetic `Goal Spend` income, what "Move
  money → Net-Zero" writes). That money already has its job; offering it again would let a slider carve
  it back into a savings goal and quietly undo the move. Net itself and Net-Zero's cumulative value
  still count it — only the ask leaves it out. The same figure drives `validatedMonth` (write path),
  the auto-dismiss reconcile and the "Available to give a job" preview, so all four agree; a month
  that was only positive because of a move doesn't prompt. "Pay with goal" rows use the purchase's
  category and still count (they cancel a purchase in the same month). Dec 2026: $3,054.06 Travel →
  Net-Zero on Dec 3 made the prompt read "$11,012.05 ahead"; the real surplus was $7,957.99, and
  ~$6,290 of that was the extra cheque each (6 paydays vs 4).
- **Mortgage is excluded** (controlled via Scotia prepayments) — only `kind='savings'`, non-archived
  goals are eligible.
- **Decision strip** (top of the prompt, live as the sliders move): **Surplus** (the ceiling) ·
  **On 2 paycheques** (`typicalNet`, hidden in normal months) · **Keep for Net-Zero** (`minNetZero`,
  the same figure the remainder row shows) · **Free to move** = surplus − that minimum, which turns
  amber once the sliders eat into it. The first two say *whether* the surplus is repeatable, the
  last two say *how much* of it is genuinely spare.
- **Per-goal progress**: each slider shows `saved of target → after`, a percentage, and a two-tone
  bar (grey = current balance, green = the slice being added). Without it the sliders are a choice
  between names rather than between "nearly there" and "barely started". Balances come from
  `savingsValue` over `goal_entries`, the same basis as the Goals page.
- **"Available to give a job"** (`computePendingSurplus` → `app/components/PendingSurplusCard.tsx`),
  the card beside the Net-trajectory (Year) chart: a **preview** of the surplus the prompt will
  offer when the in-progress month closes. The chart says how far the year is from its Dec 31
  target; this says what's in hand to close it. Shows the month's net so far, the countdown to
  close, and the gap **before vs after** sending it to the year's target (send it elsewhere and the
  gap is unchanged) — plus whether it clears `minForTarget`, the required-path slice
  (`-completedBaseline / monthsRemaining`, the trajectory chart's dashed slope). Nothing is written:
  allocation only happens through the prompt itself.
  - Uses **as-posted** net, never the Income page's levelled figure (§Income): allocation moves real
    dollars, and a 3-paycheque month genuinely has the third cheque in the bank. Levelling the
    headline would be actively wrong here — the prompt offers one figure per month, so the
    unoffered remainder would never get a job.
  - Instead, a 3-cheque month is **called out**: `paydayContext` values the extra cheque and the
    card reports what an actual **2-paycheque month** nets, so the surplus isn't mistaken for
    repeatable capacity (it's what funds the 2-cheque months around it).
  - **This figure differs from the Income page's levelled bar for the same month, on purpose.**
    Levelling credits every month `26/12 = 2.179` cheques so months compare fairly; the card
    subtracts a **whole** extra cheque, because "how much can I give away and still cover a lean
    month?" wants the conservative answer. Jul 2026: levelled **$3,176.78** vs 2-cheque
    **$2,209.32** — exactly 0.179 of a cheque apart. Labels must stay distinct ("A 2-paycheque
    month" vs the chart's levelled bars) so the two are never read as the same quantity.

### Behaviour
- **Dating:** carved contributions are dated (`occurredAt`) to the **completed source month** (its
  last day), so the month you click "allocate" shows no new spend; the source month's net drops and
  gains a Savings/Investment line (accurate — it was that month's surplus). This same `occurredAt` is
  what the Goals hero's **"invested this/last month"** counts by (§10), so a surplus allocation shows
  as savings in its source month there *and* in the 50/30/20 card — never in the month you clicked.
- **Start floor:** the feature begins with **June 2026** (`SURPLUS_START_MONTH`) — the first month
  whose surplus is allocated (when July's data lands). Anything before it is ignored entirely (no
  prompt, no auto-file).
- **Candidates** (`completedNetPositiveMonths`): months `≥ SURPLUS_START_MONTH` and `< anchor` whose
  `netOverRange(ym,ym) > 0`. The `< anchor` bound is itself the "month is done" rule (§15): a month
  only prompts once a newer month has data, so its net (and surplus) is already final.
- **Queue** (`loadSurplusPrompts`): with an active Net-Zero goal, only the **most recent** un-actioned
  month prompts (older ones are absorbed by cumulative net — `reconcileSurplusAllocations` auto-files
  them as `dismissed`/all-to-Net-Zero, mirroring `reconcileNetZeroGoals`). With **no** Net-Zero goal,
  every un-actioned net-positive month prompts (they **stack**) — every dollar must get a job.
- **Confirm** (`confirmAllocation`): Σ ≤ 100; **Σ must == 100 when there's no Net-Zero**. Carves the
  slices, then records `month_allocations` (`status='allocated'`, `percents`).
- **Dismiss** (`dismissAllocation`): with Net-Zero → record `dismissed` (all to Net-Zero, no writes);
  with no Net-Zero → auto-apply the **previous** month's split (or an equal split).
- **Preselect** (`autoContributePreselect`, per month since it depends on that month's surplus):
  **auto-contribute rules first** — each savings goal with an `autoContribute` amount is pre-filled
  that fixed dollar figure, in **goal priority order** (`sortOrder`, the drag-to-sort order), each
  **capped at the surplus left**; so when the surplus can't fund every rule, higher-priority goals
  win and the badge notes the partial fund. Then any **leftover** is split across the remaining
  (non-auto) goals using **last month's percentages**, scaled down proportionally to fit. With no
  rule and no prior month it falls back to `defaultPercents` (equal split / all-to-Net-Zero). An auto
  rule has **no start month** — it applies the next time the prompt shows and never to already-actioned
  months. Mortgage & Net-Zero are unaffected (never eligible). Mortgage Freedom and Net-Zero are the
  goals the owner explicitly wanted left out.
- **Locked floor**: the auto-contribute amount isn't just a preselect — the slider/number input for
  that goal can't be dragged below it (the min is capped at the surplus itself when the surplus falls
  short, same as the partial-fund case above). The owner can still add *more* than the rule on any
  given month; the only way to give *less* is to lower or clear the `autoContribute` value on the goal
  itself (`GoalsManager` edit panel).
- **Self-disables at target**: a goal with a `targetAmount` stops being auto-contribute-eligible (no
  preselect, no locked floor) once its balance reaches that target — `activeAuto` in
  `loadSurplusPrompts`. Goals with no target keep the rule forever; the `autoContribute` value itself
  is untouched, so it comes back into effect if the balance later drops below target (e.g. after a
  withdrawal).

`month_allocations` (`month` unique, `status`, `percents` jsonb of `{ "<savingsGoalId>": pct }`,
fractional)
records one row per actioned month; confirm/dismiss are idempotent (re-check + `onConflictDoNothing`).

> **Caveat:** carves are a *conceptual earmark* of cash that stays in chequing — don't *also*
> allocate the same dollars again via a real imported transfer review (§10), or the goal double-counts.

Run after pulling this change: `npm run db:push` (adds `month_allocations`). Sliders now work in
**dollars** and the preselect honours per-goal **auto-contribute** rules (above).

## 11. Demo mode (read-only showcase)

The login page has an **"Explore the demo"** button (`enterDemo`, `app/actions/auth.ts`) that
starts a session **with no password**. It mints the normal signed session cookie but with a
`demo: true` flag in the payload (`app/lib/session.ts`), so it authenticates for navigation like
any session. `isDemoSession()` (`app/lib/demo.ts`) reads that flag.

- **All data is synthetic.** Every read path branches on `isDemoSession()` and returns the
  fabricated dataset in `app/lib/demo-data.ts` instead of touching the database — so a visitor
  never sees real numbers. The data is generated deterministically (seeded PRNG) from one
  canonical set of transactions/merchants/categories, so every page is internally consistent.
  Branch points: `loadAllFlows` (covers Overview/Trends/Income/Budget/Custom/Settings),
  `getBudgetSettings`, `loadProjectionRules`, `loadGoalsData`, `loadPendingReviews`, and the
  direct table reads in each page (dashboard, budget, settings, activity, merchants, categories,
  custom).
- **Read-only.** Every mutating Server Action calls `requireAuth()` first, which **throws** for a
  demo session — so one check blocks all writes. Read loaders never call `requireAuth`, so demo
  reads work. A sticky amber banner (`app/components/DemoBanner.tsx`, rendered from the root
  layout) says editing is disabled and offers "Exit demo" (logout).
- The synthetic dataset is committed (safe — it's all made up). When adding a new page/loader,
  add an `isDemoSession()` branch so it doesn't fall through to real data.

## 12. Emergency Fund (Goals page card)

Tracks the owner's **emergency funds** across three accounts: the two chequing accounts
(Tangerine + Scotia) plus a manual **low-risk investment**. Pure math in `app/lib/emergency.ts`,
server actions/loaders in `app/actions/emergency.ts`, UI in `app/components/EmergencyFund.tsx`
(rendered on `/goals`). State is one table, `account_snapshots` (id, `source` ∈ {tangerine, scotia,
investment}, absolute `balance`, `occurred_at`, note) — the same ABSOLUTE-snapshot model the
mortgage uses. Sources are listed in `ACCOUNT_SOURCES` with an `autoTracked` flag.

- **Seed + self-tracking:** the first snapshot per account is the owner-entered **starting
  balance**; thereafter the balance updates from imported bank flows. **Current balance** = latest
  snapshot + Σ of real bank flows since it (`balanceAsOf`). When the daily sync scrapes the bank's
  own balance (`/api/ingest-balance` → `ingestLiveBalance`) it writes a fresh snapshot (note
  `'sync'`, idempotent per day), so the model **re-anchors on the real figure daily** and any
  drift is absorbed automatically; the flow-projection remains the fallback between/without
  scrapes. **Fund total** = Σ over all accounts.
- **Same-day boundary (causality, not date alone):** a flow dated on the snapshot's *own* day counts
  only if it was imported **after** the snapshot was recorded (`flow.createdAt > snapshot.createdAt`).
  So a transfer imported the same day you seed/enter a balance still moves the fund, while a manual
  correction you type *after* a transfer is already imported does **not** double-subtract it. Both
  `transactions` and `account_snapshots` carry `createdAt`; ties on the same day pick the latest-
  recorded snapshot as the base.
- **`investment` source — now DERIVED from the TFSA holdings (§16):** the line is no longer a manual
  number. `loadEmergencyFund` synthesizes `investment` balance snapshots from the TFSA
  `holding_snapshots` (one per snapshot date, summed across TFSA accounts via
  `loadTfsaInvestmentSnapshots`), so it equals the **total TFSA** market value and auto-updates with
  each monthly holdings sync. It's flagged `derived: true` (no manual "update balance" control), and
  `recordBalance` rejects manual `investment` writes. The **RESP is excluded** (locked for
  education). `loadBankFlows` still only queries the two chequing banks, so the TFSA line has no
  flows — just its latest derived snapshot. (Historically this was a manual "low-risk investment"
  number, but that was double-tracking the TFSA money-market holding.)
  - **TFSA mode toggle** (`emergency_config.tfsaMode`, default **`crash_adjusted`**): how much of the
    TFSA counts as emergency-accessible cash. Three modes, set via `setEmergencyTfsaMode`:
    - **`crash_adjusted`** (default) — the **whole** TFSA discounted by a configurable haircut
      (`emergency_config.tfsaHaircutPct`, default **30**, set via `setEmergencyTfsaHaircut`, clamped
      0–90): counted value = `whole × (1 − pct/100)`. This lets the TFSA hold pure growth ETFs (e.g.
      XGRO) while the emergency figure reflects what it'd realistically be worth mid-crash. 30 ≈ an
      80/20 ETF's worst realistic drawdown; ~45 for 100% equity. The haircut is applied to every
      derived snapshot, so the history line is discounted too.
    - **`cash_equivalent`** — only the **cash-equivalent** holdings (asset class matching `/cash/i`,
      e.g. the ZMMK money-market — a stable reserve that doesn't swing with the equity markets).
      Requires such a holding to exist: when the TFSA holds **none**, this option is **disabled** in
      the UI and the chosen mode falls back to `crash_adjusted` (`effectiveTfsaMode`), with an in-card
      explanation (`cashReserveAvailable` / `tfsaModeReason`).
    - **`whole`** — the full TFSA market value, undiscounted.
- **Manual correction:** "Update balance" just inserts a newer absolute snapshot, which re-anchors
  and absorbs any drift (like `updateMortgageBalance`). No relevant interest is modelled (these are
  chequing accounts).
- **Which flows move the fund:** `loadBankFlows()` queries `transactions` **directly** (not
  `loadAllFlows`, which drops card payments) for `source ∈ {tangerine, scotia}` AND `external_id NOT
  LIKE 'goal:%'`. Real cash delta per row = **`-amount`** (bank amounts are stored negated). So a
  Scotia payment toward a card, or an investment transfer out, **lowers** the fund; salary/deposits
  **raise** it. Synthetic goal moves (`goal:%`) are excluded — no real cash moved.
- **Interaction with goals / 50/30/20 (owner scenarios):**
  - Move $900 savings → investment: the real Scotia "customer transfer" row **lowers the fund**
    automatically; tagging it to a goal makes it an `Investment` expense → counts as **Savings**.
  - Add $900 to a goal as an `asExpense` deposit **without moving money**: creates an `Investment`
    expense (counts as **Savings**) but its `goal:%` external id is **excluded** from `loadBankFlows`,
    so the **fund is unchanged**.
- **History chart:** `historySeries` gives the month-end fund total from the first snapshot month,
  rendered with `LineChart` to help decide when to move surplus cash into investments.

Run after pulling this change: `npm run db:push` (adds `account_snapshots`).

## 13. Emergency-fund runway (dashboard card)

A dashboard card paired with the 50/30/20 rule (half-width each) answering **"how many months
would the emergency fund last if income stopped?"** — against the owner's **9-month** target
(the common rule of thumb is 3–6 months; this household aims higher).
Pure math in `app/lib/runway.ts` (`computeRunwayInputs` + `buildScenarios`), client widget
`app/components/charts/RunwayWidget.tsx`, fund total from `loadEmergencyFund()` (§12).

- **Monthly burn** = recent **Needs + Wants** spend (the 50/30/20 consumption buckets),
  averaged over the most recent **complete** months (default 6; the in-progress anchor month is
  excluded). Investing/Savings and **extra mortgage prepayment** are assumed **paused** in an
  emergency, so they're excluded. Travel is tracked separately so the widget's **"Exclude trips"**
  checkbox can drop it (a discretionary cut). This window is independent of the dashboard period
  selector — it's a stable monthly figure.
- **Salary split** matches the Income page: `Salary` category, **Tangerine = self**, **Scotia =
  partner** (display names from `SELF_NAME` / `PARTNER_NAME`). Non-salary income (family support,
  benefits, …; excludes Goal Spend) is assumed to **continue**.
- **Scenarios** (`buildScenarios`): runway = `fund / max(0, burn − remainingIncome)`:
  - **No salary — self** → remaining = partner salary + other income.
  - **No salary — partner** → remaining = self salary + other income.
  - (Both losing pay at once is omitted — treated as not a realistic case.)
  - When remaining income ≥ burn the runway is **∞** (income covers expenses).
- **Available cash** (the fund the runway divides by) = emergency-fund total (§12) **−
  outstanding credit-card balance** (`loadOutstandingCardBalance`). Per card the preferred figure
  is the **live balance scraped by the daily sync** (`live_balances` — the card site's own "Current
  balance", used while ≤ `SYNC_STALE_MS` old); when the scrape has been failing it **falls back**
  to the transaction-derived estimate (unpaid-cycle sum: charges +, payments/refunds −, clamped
  ≥ 0, since the last `is_payment` row). A big recent card purchase (e.g. a $10k car) drops
  the runway immediately, before the statement is even paid; paying it later just moves the money
  from "card balance due" to a real bank outflow, so available cash — and the runway — stay
  consistent. This nets out **only in the runway**; the Emergency Fund card (§12) is unaffected.
- **Visual:** one bar per scenario on a fixed months axis with a **9-month target green zone** and
  ticks at 6 & 9; the fill is colored red (< 6), amber (6–9) or green (≥ 9 / ∞).
- **Headroom to target** (`headroomToTarget`): for the **worst single-earner case** (the *higher*
  earner losing their job — shortest runway), `targetCash = 9 × worstNetBurn`; if available cash
  exceeds it the surplus is **"move-out" headroom**, otherwise the gap is **"add to reach 9 months."**
  Recomputed live as the exclude-trips toggle changes the burn.
- **Runway trend** (`runway_snapshots`, `recordAndLoadRunwayHistory`): the worst-case runway is
  recorded **once per day it changes**, starting the first day the dashboard is viewed (no
  back-fill), via the write-during-load pattern (`ensureMortgageGoal`-style). `RunwayHistoryChart`
  plots it with a dashed 9-month target line, the line/area in the **current** status color and each
  dot in its own status color (green/amber/red). `months` is null = ∞ (plotted at the top).

## 14. "Safe to move" cash-flow tool (bottom half of the Emergency runway card)

The Emergency runway card is split vertically: the runway (§13, a *job-loss* horizon) stays on top
and a **"safe to move"** tool sits below it, answering a different question — *for each chequing
bank, how much cash can I move to investment today without dipping below a comfort buffer before my
next pay?* Pure math in `app/lib/cashflow.ts`, loader/actions in `app/actions/cashflow.ts`, client
widget `app/components/charts/SafeToMoveWidget.tsx` (rendered inside the dashboard's Emergency
runway `Card`, after `RunwayWidget`). State is one singleton table, `cashflow_config`.

- **The trough model** (`projectAccount`): build a forward calendar of scheduled events per account
  (income +, bills/CC payment −), walk a **45-day** window day-by-day from today, and take the
  **lowest running balance** (the trough). `safeToMove = max(0, trough − buffer)`. Every occurrence in
  the window counts, so biweekly pay contributes the 3 (sometimes 4) cheques it really pays.
  `paydaysInWindow` surfaces that count next to *Next pay*. The day-of-month
  variation falls out naturally — less is movable before bills hit, more right after payday. The
  function is pure so the **client recomputes it live** as the owner edits the inputs.
- **Schedule = inferred, then editable** (`inferSchedule` + `applyOverrides`):
  - **Income** — `Salary` + other income-kind deposits (reimbursements excluded), split by the bank
    they land in (Tangerine/Scotia). Needs ≥ 2 months of signal. Deposits are merged **per day**
    first (a split direct deposit posts twice on one day = one payday), then a cadence is inferred
    from the actual dates (`payCadence`):
    - **Biweekly/weekly pay → a day-cadence event** (`cadenceDays`, 14 or 7): it repeats every N days
      from the **last real payday**, `amount` is **one cheque** (median of the last 6), and
      `dayOfMonth`/`cadenceMonths` are ignored. Required: median gap 6–16 days, ≥ 4 paydays, ≥ 70% of
      gaps within ±3 days of the median, and ≥ 4 **distinct days-of-month** — that last test is what
      separates drifting biweekly pay from semi-monthly pay on two fixed dates. A biweekly cheque
      modelled as "monthly on the median day" both mis-dates *Next pay* (once that day-of-month has
      passed it jumps to next month) and drops a cheque from the 45-day window, so this matters.
      Its override key carries the cadence (`income:14d:tangerine|Salary`) so an `amount` override
      saved against the monthly shape (a month's total) can never be re-applied as one cheque.
    - **Everything else stays monthly** — typical day = median day-of-month, amount = recent-month
      average. Child benefit, interest and semi-monthly deposits belong here.
  - **Bills** — bank-paid recurring merchants: the fixed **Home** category, projection-rule
    merchants (§8c), or any `isRecurring` bank-sourced merchant. Account = the bank they post from,
    day = median, cadence inferred from month-gaps (so quarterly Water lands every 3rd month),
    amount via `projectedAmountForMonth` when a rule exists else the recent-month average. Card-paid
    merchants are **skipped** — they're already inside the CC balance.
  - **CC payment** — one event per card for its **current outstanding balance**
    (`loadOutstandingByCard`, the unpaid-cycle sum split per card), routed to whichever bank pays it
    (`cardAccounts` mapping, **default both cards → Tangerine**), on the owner's **`ccPaymentDay`**
    (default the **11th** — the owner pays both cards the same day; the most important date to be
    covered for). Plus a **pending-charges cushion** (`ccPendingBuffer`, default **$400** combined)
    added on the payment day, split across the paying accounts, because charges still *pending* on a
    card haven't exported to CSV yet so the outstanding figure understates the real payment. Each CC
    event fires **once** in the window (next cycle's charges are unknown).
- **Owner edits persist** in `cashflow_config` (singleton): per-account `buffers` (fixed $ cushion),
  `cardAccounts` (card→bank), `ccPaymentDay` (int) + `ccPendingBuffer` (the card-payment day &
  pending cushion above), per-event `overrides` (`dayOfMonth`/`amount`/`account`/`enabled`), and
  `unplannedExpense` (day-cadence income takes `anchorDate` — the next date it lands — instead of
  `dayOfMonth`, and later occurrences step from it). Inference is always the default; overrides only
  correct it. The editor
  round-trips them via `saveCashflowConfig` (blocked in demo by `requireAuth`).
- **Info "i"** — a toggle in the widget header (`InfoPanel`) explains, in plain language, exactly how
  each figure is derived (the trough model, money in/out, the card payment day, the pending cushion,
  buffer, unplanned expense, and stale-bill dropping) so the number is never a black box.
- **Unplanned expense** — a manual "big expense before my next card payment" input (account +
  amount) applied as a one-time outflow; it drops the affected bank's safe-to-move figure live.
  Persisted so it survives reload, with a "clear" control. Philosophy: approximate + a safety
  buffer, and reversible — if a month surprises you, move the cash back from investment.
- **Demo:** `demoCashflowPlan()` returns a synthetic two-account schedule so the card renders for
  visitors; edits are blocked.

Run after pulling this change: `npm run db:push` (adds `cashflow_config`).

## 15. Projects (`/projects`)

Answers "how much did one real-world thing cost?" — a trip ("UK 2026"), a renovation, a
wedding — by **grouping arbitrary transactions**, independent of categories. State is two
tables (`db/schema.ts`): `projects` (name, emoji, color, optional `cover_image_url`,
`start_date`/`end_date`, notes, sortOrder, archived, `dashboard_dismissed`) and `project_transactions` (a
many-to-many join, unique on `(project, transaction)`, cascade on either delete). Logic/loaders
+ actions are in `app/actions/projects.ts`; pages `app/projects/page.tsx` (grid of cards) and
`app/projects/[id]/page.tsx` (detail); UI `ProjectsManager.tsx` + `ProjectDetail.tsx`.

- **Linked payment plan (§29).** A payment plan can link a project: every transaction added to
  the project later joins the plan automatically (with a notice). The header's **💳 Spread this
  trip over months** starts one from the project — every eligible member ticked, untick what stays
  out — and links it; once linked the header shows **"💳 In payment plan: <name>"** (a link to the
  plan) and the card repeats the link.
- **Pure overlay (no AI).** Membership never recategorizes a transaction or changes its `flow`,
  so spend analytics, Budget, Income and the runway are **untouched**. A transaction can belong
  to more than one project. Removing it from a project never alters the transaction. All
  categorization here is deterministic — there is no LLM anywhere in the app.
- **Project total** = Σ member `amount` (refunds net normally; payments aren't added). The detail
  page breaks the total down **by effective category** and **by who paid** (`cardholderName`, §4b),
  and lists the member transactions with a per-row "✕ Remove".
- **Cover photo** lives in **Vercel Blob** (`@vercel/blob`): `setProjectCover` `put()`s the file
  and stores only the public URL on `projects.cover_image_url`; replacing/removing `del()`s the old
  blob. Needs `BLOB_READ_WRITE_TOKEN` in the environment (create a Blob store in Vercel). Without
  it, cover upload errors but every other part of the feature works.
- **Adding members** — the Activity page (`/transactions`) has a **Select** mode: checkboxes →
  a sticky bar → pick an existing project (or type a new name) → `addTransactionsToProject`. Rows
  already in a project show a small project badge. (`loadProjectsForPicker` +
  `loadProjectMemberships` feed this.)
- **"Add a transaction" search** (`searchProjectTransactions`, the box above the member
  list on the detail page) — live, debounced free-text search over **the last 2 years** of
  transactions, matching merchant name / raw statement line / note, or **absolute amount**
  for a numeric query ("251.56", "$112"). Two years rather than the project's own date
  window because bookings are routinely paid a season ahead (a December Ontario Parks
  charge belongs to the *next* summer's camping project). Card payments are excluded; rows
  already in the project come back flagged "✓ Added" instead of being hidden. Adding from
  here is the same `addTransactionsToProject`, so it also un-dismisses a tombstoned row.
- **"Suggested — review"** (`loadProjectCandidates`): transactions inside the project's
  `[start,end]` window whose `country` is **unknown** (Amex/bank rows carry no country code, so we
  can't prove they were foreign), excluding payments and any txn that already has a membership row
  (member *or* dismissed). When the project has **auto-fill** set to `self`/`partner`, the list is
  additionally scoped to **that person's cards** (`cardScopeFilter`, the same `PARTNER_CARDS`
  mapping auto-fill uses) — a "partner's cards" project must never suggest the other person's
  spend, and bank rows (null `card_last4`) count as *self*. The owner **Adds** the ones that belong
  or **Dismisses** the rest (per-row or "Dismiss all"). Dismiss writes a `dismissed = true`
  tombstone row so the txn never reappears here; Adding it later flips it back to a real member.
  This is the manual safety net for the country-data gap below.
- **Removing a member** (`removeTransactionsFromProject`) also writes a `dismissed = true`
  tombstone rather than deleting the row — otherwise the next auto-fill / suggestion pass would put
  it straight back. Adding it again flips the tombstone back to a member.

### Camping projects (`Camping <year>`) — the one automated project

A yearly project answering "what does the camping setup (truck + trailer + storage) cost?".
Rules live in `sync/lib/camping.ts`; two entry points share them so they can't drift:
`scripts/camping-projects.ts` (the 2025/2026 backfill, trips reconstructed by hand from
statements) and `sync/camping.ts` (the monthly refresh). Exactly three things go in:

- **Fees** — campground / Ontario Parks charges, counted in the **season they are for**, not
  when paid (bookings run months ahead: a December Ontario Parks charge is next summer's).
  Season window for year `Y` = `[Y-1-11-01, Y-10-31]`. A **$100 floor** drops the small
  on-site taps (firewood, ice) at a park whose booking is already counted; every Ontario
  Parks reservation-system row counts, including `$8.50` fees and refunds.
- **Gas** — fills of **$20+** from the **day before a trip starts through its last day** (the
  tank out and the tank home), scoped to the `Cars` category so a phone shop can't match.
- **Storage** — the `$111.87`/month Interac e-transfer for the trailer, on a cash basis.

On-trip food, firewood and fun are deliberately **out** — the project measures the setup, not
the holiday.

**Monthly job** (`sync/camping.sh` + `sync/launchd/com.budget.camping.plist`): reads the trips
the owner logged in the RV app (Firestore project `rv-groceries`, authed with the Mac's own
`gcloud` token — no service-account key in the repo), creates `Camping <year>` if the year
turned over, widens the project's date window to cover the trips, and adds the season's fees /
gas / storage. It then asks **`claude -p` (Opus, high effort, WebSearch allowed)** to classify
the transactions the rules did *not* claim, so a campground never paid before still lands in
the total. That sweep is **best-effort**: if it fails the deterministic picks are still written.
Only ids that were actually offered are accepted back, so a hallucinated row can't reach the DB.
The LaunchAgent fires **daily**; the wrapper is the monthly gate (a stamp file holding the
`YYYY-MM` of the last success) — so a failed run simply retries the next day until it works.
Everything is additive: membership inserts use `ON CONFLICT DO NOTHING`, so a row the owner
removed (a `dismissed` tombstone) never comes back. Trips **not** logged in the RV app still
get their fees, but not their gas — gas is scoped to trip windows.

### Dashboard reminder

A dated project surfaces on the **Overview** (`app/page.tsx`, `ProjectReminderBanner`) while its
window is near or current: from **21 days before `start_date`** through **10 days after `end_date`**
(`end_date` defaults to `start_date`). `loadDashboardProjects` classifies each as **upcoming**
(starts in the future), **active** (in the window), or **wrapup** (ended, in the +10-day tail), and
shows the member count / total-so-far. The owner can **Dismiss** one **only once it is over** (the
`wrapup` phase — the button is hidden while upcoming/active, and the action rejects otherwise), which
sets `projects.dashboard_dismissed = true` (persisted, cross-device) so it never reappears;
otherwise it clears on its own once the +10-day tail elapses. Undated projects and the demo never
appear.

### Auto-fill (trip mode)

An optional setting on a project (`projects.auto_fill ∈ {self, partner, both, null}`) that
auto-populates credit-card transactions for the chosen cardholder(s) within the project's
`[start_date, end_date]` window. Only **master/amex** (credit card) sources are included —
bank rows are left for the existing "Suggested — review" path. Card ownership is determined
from `PARTNER_CARDS` in `.env.local` (the same mapping as the cardholder badge on Activity).

Two destinations:
- **Auto-added** (`needsReview = false`) — transactions that are NOT effectively recurring (i.e.
  `coalesce(txn.is_recurring, merchant.default_recurring, false) = false`). These appear
  immediately in the project member list and count toward the total.
- **Auto-filled — needs review** (`needsReview = true`) — effectively recurring transactions
  (bill-like: subscriptions, Koodo, insurance, etc.). Shown in a separate "needs review" section
  above "Suggested — review". The owner **Adds** (flips `needsReview → false`) or **Dismisses**
  them.

`project_transactions.needs_review = true` rows are excluded from the project total, member list,
and Activity badges — they are staging, not confirmed members.

Auto-fill runs:
- on **project creation** (if dates + auto_fill are set);
- on **`updateProject`** whenever `auto_fill`, `start_date` or `end_date` changes — turning the
  setting on after creation, or widening the window, must fill immediately;
- after **every ingest** — `importCsv` and the `/api/ingest` sync endpoint call
  `runAutoFillForAllProjects()`, which sweeps every non-archived project that has auto_fill +
  both dates. This is what makes spend imported *during* a trip land in the project without the
  owner doing anything;
- manually via **"Refresh auto-fill"** on the detail page.

It is idempotent: `onConflictDoNothing` plus the dismissal tombstones mean existing user decisions
(manual adds, dismissals, approvals, removals) are never overwritten or resurrected.

`loadProjectMemberships` (Activity badges) excludes `needsReview = true` rows so the badge only
appears once the owner confirms the transaction belongs to the project.

### First project — UK 2026 (one-time deterministic seed, since removed)
The "UK 2026" project (2–12 Apr 2026) was bootstrapped once by a throwaway script
(`scripts/seed-uk-2026.ts`, deleted after it ran — future projects are made in the UI). It
applied these deterministic rules; recorded here so the membership is explainable:
1. **Air Canada** flights bought in **Feb 2026** (the May Air Canada charges are a *different*
   trip — excluded).
2. **Airbnb** charged **Mar 1 → Apr 12** (after Feb, capped at the trip end so a later Airbnb for
   the other trip is left out).
3. **Foreign spend in the window (Apr 2–12)**: `country` present and **≠ `CAN`** (codes are
   ISO-3). In-Canada rows (e.g. Ontario camping) are excluded automatically.

> **Country-data caveat:** `country` is only populated for **Master/Rogers** card rows (from
> "Merchant Country Code"). **Amex and bank rows have no country**, so foreign Amex/bank spend in
> the window is **not** auto-added — it surfaces in "Suggested — review" for manual confirmation.

- **Demo:** `demoProjects()` / `demoProjectDetail()` (`app/lib/demo-data.ts`) return a synthetic
  "Italy 2025" project so the feature renders for visitors; writes are blocked by `requireAuth`.

Run after pulling this change: `npm install` (adds `@vercel/blob`) and `npm run db:push` (adds
`projects`, `project_transactions`).

## 16. Investments (`/investments`)

Tracks the owner's **registered brokerage accounts at iTrade** — a TFSA, a RESP, later a second
TFSA (the partner's) — answering three questions a single institution never answers together:
*how much is it worth (in CAD)?*, *how much TFSA room is left right now?*, and *how much free
government grant is still on the table this year?* It is a **deterministic overlay** on the
existing transfer/goal machinery — **no live prices, no trading feed, no AI**. Page
`app/investments/page.tsx`, client UI `app/components/InvestmentsManager.tsx`, server
actions/loaders `app/actions/investments.ts`, pure math in `app/lib/tfsa.ts`, `app/lib/resp.ts`,
`app/lib/holdings.ts`, FX in `app/lib/fx.ts`.

### Tables (`db/schema.ts`)
- **`registered_accounts`** — `kind ∈ {tfsa, resp, rrsp, fhsa, nonreg}`, `name`, `owner ∈
  {self, partner}` (default `self`, so a future partner account is distinct — display names from
  `SELF_NAME`/`PARTNER_NAME`, never committed), `brokerageAccountNo` (the iTrade number from the
  CSV filename), `currency`. TFSA carries a `roomBaselineAmount` + `roomBaselineDate`; RESP carries
  `beneficiaryBirthYear`, `grantBaselineReceived`, `contributionBaseline`, `grantCarryForward`.
- **`holding_snapshots`** — one CSV import per account at a point in time: `occurredAt`, the
  `fxUsdCad` rate **used and stored** (so the CAD total stays reproducible), and a denormalized
  `totalValueCad` (drives the value-over-time trend). `holding_positions` are its rows (symbol,
  asset class, currency, quantity, book/market value native **and** in CAD, all-time change %/$).
- **`registered_contributions`** — the ledger behind room/grant. `kind ∈ {contribution,
  withdrawal}`, positive `amount`, `occurredAt`, and `transactionId` (**unique**) set when the row
  came from tagging an imported transfer (idempotent), null for a manual entry.

### Contribution room & grant are DERIVED, never stored
Tagging a transfer instantly recalculates everything; the number is always at least as current as
CRA's (which only updates after you file).
- **TFSA** (`computeTfsaRoom`): `room = CRA baseline + Σ annual limits since the baseline year −
  Σ contributions on/after the baseline date + withdrawals already returned`. The owner enters the
  **CRA-confirmed "room as of Jan 1"** as the baseline (e.g. `$23,756 @ 2026-01-01`) so tagged
  transfers never double-count prior years. Federal annual limits are a constant table
  (`TFSA_ANNUAL_LIMITS`, 2009–2026; a future year falls back to the latest known and is flagged
  *estimated*). Two CRA rules are enforced as warnings: **(1)** a withdrawal's room only returns on
  **Jan 1 of the next year** (same-year withdrawals are surfaced as `withdrawalsPendingReturn`, not
  added back); **(2)** re-contributing it the same year is an **over-contribution** (1%/month
  penalty) unless there's other room. `room < 0` → over-contribution warning.
- **RESP / CESG** (`computeRespGrant`): 20% match, **$500/yr** on the first $2,500 (up to
  **$1,000/yr** with one year of carry-forward), **$7,200** lifetime grant, **$50,000** lifetime
  contribution cap, grant paid through the year the child turns **17**. The headline output is the
  actionable one — *"deposit $X more before Dec 31 to capture $Y in free CESG grant"*
  (`roomToMaxGrantThisYear` / `freeGrantAvailableThisYear`). `grantBaselineReceived` /
  `contributionBaseline` are the totals before tracking started (for the lifetime caps).

### Holdings import (FX-normalized, deterministic value)
Per account, the owner uploads the iTrade **portfolio CSV** (`parseHoldings`, header `Security
name,Symbol,…,Market value ($)` — distinct from the transaction statements in `app/lib/csv.ts`).
**USD positions** (e.g. QQQ, KWEB) are converted to CAD with a single **USD→CAD rate**: an explicit
override wins, else the **live Bank of Canada Valet rate** (`fetchUsdCadRate`, key-less, cached 1h),
else the previous snapshot's rate, else 1 — and the rate is **stored on the snapshot**. So summing
a mixed-currency portfolio is always a correct single CAD figure, and historical snapshots never
drift. An FX fetch failure never blocks an import.

### Contributions come from tagging transfers (the loop-closer)
The existing dashboard **transfer-review** (§10) already queues every Scotia→iTrade transfer (the
recurring $900 and lump sums). It now also asks **"which registered account?"** on the outbound
"counts as investment" treatments; choosing TFSA/RESP writes a `registered_contributions` row via
`recordTransferContribution` (`resolveTransferReview` `registeredAccountId`). This is a **pure
overlay** — it never changes the transaction's `flow`/category, so spend analytics, the Goals
system and the 50/30/20 savings bucket are untouched; it only feeds the room/grant math. Manual
contributions (for deposits the bank import missed) can be added on the account's Contributions tab.

### Monthly holdings auto-sync (iTrade)
A **monthly** launchd job (`sync/run-itrade.{ts,sh}`, `com.budget.sync.itrade.plist`, the **25th**
at 11:30) downloads each account's iTrade portfolio CSV and refreshes its holdings snapshot — the
holdings analogue of the daily transaction syncs (AUTO_SYNC_PLAN.md). It **reuses the Scotia login**
(same adapter + Keychain creds + device trust, its own browser profile `itrade`), then for each
account opens its iTrade overview page, clicks **Download CSV**, and POSTs the export to the
token-authed **`/api/ingest-holdings?account=<brokerage#>`** → `ingestHoldings` (the same parse/FX/
snapshot path as the manual upload). The account list — **URLs are account-identifying, so NOT
committed** — lives in `sync/itrade.accounts.json` (gitignored; template
`sync/itrade.accounts.example.json`). Failure handling matches the other syncs **at the runner
level** — a macOS notification, a failure screenshot, and the wrapper's 4× retry — but it is
deliberately **not** wired into the dashboard's daily-staleness banner (the 3-day threshold would
false-alarm a once-a-month job). Holdings move slowly, so monthly is enough; re-running adds a fresh
snapshot (the value-over-time trend), it does not dedup like transactions. **The deployed app must
have this code + `INGEST_TOKEN` for the sync to ingest in prod (deploy required).**

### Cross-feature hooks (where Investments shows up elsewhere)
The tab is a standalone lens, but it surfaces in two other places (both read-only derivations — no
double-counting, since the underlying transfers are already an `Investment` expense via §10):
- **Budget page nudge** — a "TFSA room left" banner linking to `/investments`
  (`loadTfsaRoomSummary`, summed across TFSA accounts), so the planner shows how much registered
  room is still open.
- **Emergency Fund `investment` line (§12) is now DERIVED from the TFSA holdings** — the old manual
  "low-risk investment" snapshot is gone; the line auto-tracks the TFSA (cash-equivalent reserve by
  default, or whole — see §12 toggle) and refreshes with each monthly sync. The **RESP is excluded**
  (locked for education). This flows into the dashboard runway (§13).
- **Dashboard "Net worth" card** (`loadNetWorth`, `app/actions/networth.ts`) — chequing (Tangerine +
  Scotia) + investments (full TFSA + RESP market value) − the mortgage balance still owed
  (`loadMortgageProjection`). A read-only assembly (no double-counting); credit-card balances are
  excluded (a within-month timing item). It has a small history line chart that **respects the
  dashboard period** (the selector also gains an **"All"** option = `?period=all`, every month of
  history → anchor; parsed in `app/lib/params.ts`).

### Privacy / demo
`owner` and display names keep real names out of the repo (env only). `*.csv` and
`sync/itrade.accounts.json` are gitignored, so the brokerage exports and account URLs never land in
git. `loadInvestmentsData` branches on `isDemoSession()` to `demoInvestmentsData()` (a synthetic
TFSA + RESP run through the same pure engines); every mutation calls `requireAuth`, so demo is
read-only.

Run after pulling this change: `npm run db:push` (adds `registered_accounts`, `holding_snapshots`,
`holding_positions`, `registered_contributions`).

## 16b. Monthly investment report (`/accounts/investments/report`)

A deterministic **"what changed since last month"** recap over the iTrade holdings snapshots
(§16), meant to help the owner decide whether it's worth **moving something** — and, since a big
chunk sits in bonds, **when to rotate bonds into equities** (buy the dip). **No live prices, no
advice, no AI.** Engine: `app/lib/investmentReport.ts` (`buildInvestmentReport`, pure/db-free),
loader `app/actions/investmentReport.ts` (`loadInvestmentReport`), page
`app/accounts/investments/report/page.tsx` + client `app/components/InvestmentReportClient.tsx`.

### The window it compares
Per registered account it pairs the **latest** holdings snapshot with the **newest snapshot at
least ~25 days older** (`MIN_BASELINE_GAP_DAYS`) — so re-importing manually just regenerates the
report against the last month-apart snapshot ("if I manually import, regenerate if it's a month of
difference"). Needs ≥2 comparable snapshots or it shows a "not enough history yet" note.

### What it shows
- **Headline** — total value now, total $ change, **market change excluding new deposits**
  (`marketDeltaCad = Δvalue − net contributions in the window`, so a deposit isn't mistaken for
  a gain), and new money in. Net contributions come from `registered_contributions` dated **after**
  the baseline snapshot.
- **Bond-rotation / dip signal** (`computeDip`) — the portfolio's value series' trailing-peak
  **drawdown %**. Levels off named consts: `buy` ≤ **−8%** (`DIP_BUY_THRESHOLD`), `watch` ≤ **−4%**.
  A **rotate opportunity** fires only when it's a `buy`-level dip **and** ≥ **15%**
  (`MIN_BOND_PCT_TO_ROTATE`) of the portfolio is in bonds/cash — i.e. there's something to rotate
  *and* prices are low. Purely from stored snapshots; the message names the drawdown and bond %.
- **Allocation** — coarse buckets (`bucketForAssetClass`: bonds / equity / cash / other, matched on
  the iTrade asset-class label) with each bucket's value, % of portfolio, and $ change vs the
  baseline. `bondPct = (bonds + cash) / total`.
- **Biggest movers** — per-position $ change vs the baseline (new positions flagged NEW, fully-sold
  ones SOLD), portfolio-wide top 6 plus per-account lists; trivial moves < $25 (`MOVER_MIN_ABS_CAD`)
  dropped.

### Dashboard reminder ("the report is ready")
`app/components/InvestmentReportReminder.tsx` — a device-local banner mirroring the spend recap's
`ReportReminder` (§15). The **snapshot date** to nag about is decided server-side
(`loadInvestmentReportDue` → `dueInvestmentReport`, `app/lib/investmentReportSchedule.ts`): the
latest snapshot, but **only when it's ≥25 days newer than the one before it** (a real
month-over-month change). What's **seen** is `localStorage[investmentReportSeen]`
(`INVESTMENT_REPORT_SEEN_KEY`, keyed by snapshot date) — per device, not the db; opening the report
(the client sets the key) or Dismiss clears it. Demo passes `null` (never nags). The Investments
page header also links straight to the report.

## 15. Monthly report — the "80s recap" (`/report`)

A standalone, synthwave-themed recap of one month, meant to be **fun and glanceable** for a
low-patience second user (Alice). It grades the month on **effort vs. the month before** and shows a
handful of headlines, then gets out of the way. Fully deterministic (no AI). Engine:
`app/lib/monthReport.ts` (`buildMonthReport`), page `app/report/page.tsx` + `ReportClient.tsx`,
theme `app/report/report-theme.css`. Every number reuses existing analytics so it ties out with the
dashboard/budget.

### What it shows (for target month `M`, default = previous completed month)
- **Grade F→A+** — see rubric below.
- **Moved to goals** — savings-goal `contribution` entries in `M` (links to `/goals`), with the
  change vs `M-1`.
- **Net income (incl. mortgage)** — `netOverRange(flows, M, M)` (income − positive expenses, mortgage
  included; refunds/payments/transfers excluded) + % / $ change vs `M-1`. `netOverRange` is the shared
  helper in `app/lib/analytics.ts` (also used by Goals net-zero).
- **Saved toward net-0 (year lens)** — the same month net framed as a year contribution, plus the
  year-to-date cumulative net `netOverRange(flows, \`${year}-01\`, M)`.
- **Best / worst category vs last month** — from `buildOverview(M)` vs `buildOverview(M-1)`,
  best = biggest $ drop, worst = biggest $ rise. **Discretionary only**: `Home`/fixed, `CC Payment`,
  `Cash`, `Bank Fees`, `Investment` (a savings transfer, not a budget overrun) and `Uncategorized` are
  excluded (`DISCRETIONARY_EXCLUDE`).
- **Net-$0 trajectory shift** — `projectNetZeroDate` (`app/lib/budget.ts`, extracted from
  `NetBudgetTrajectory`) projects the year's net-$0 crossing as of `M` and `M-1` using the average
  net of the last up-to-3 months as pace; the difference is reported as **days earlier (good) /
  later (bad)**. Only
  computed when both months are negative-but-reachable; if `M` is already in the black it shows "in
  the black" instead.
- **Extras** — no-spend days, net-positive-month streak, top merchant, deterministic quote of the
  month (`app/lib/reportQuotes.ts`, `quoteForMonth` indexes the list by `year*12+month`; owner supplies
  the 100), and a "share with Alice" one-liner.

### Grade rubric (`gradeMonth`, effort-weighted, all knobs are named consts)
Five 0–1 signals × weights, summed to 0–100 → letter (`A+ ≥95 … D ≥38, F <38`):
- **Net improvement MoM** (30) — `net − prevNet` scaled by `NET_SWING_SCALE` ($1500 = full mark).
  Both sides are first levelled for pay cadence: `paydayContext()` (§Income) values the surplus
  cheque of a 3-cheque month and that amount is removed from that month's net **for this signal
  only** — otherwise a biweekly calendar quirk reads as effort. The headline net, the "in the
  black" signal and every other figure stay as-posted. When levelling applied, `grade.netNote`
  says which month had the extra cheque and the breakdown table shows it.
- **Net-$0 pulled earlier** (25) — days the crossing moved (or 1.0 if in the black), `ZERO_SHIFT_SCALE`
  (30 days = full mark).
- **Money moved to goals** (20) — 0.2 none / 0.7 some / 0.9 ≥ last / 1.0 more than last.
- **Discretionary spend down** (15) — relative drop vs last month.
- **In the black** (10) — full mark when `net ≥ 0`, else scaled by `NET_LEVEL_SCALE`.

Thresholds/weights are intentionally easy to retune after a few real months.

### When a month is "done" (`app/lib/reportSchedule.ts`)
A statement charge takes a few days to post to the CSV, so a month isn't final the instant the calendar
flips. But we don't *guess* a settling window: the moment a transaction dated in a **newer month**
appears, every pending charge from the prior month must already have posted (nothing pending can be
newer than a charge already on the statement). That signal is exactly the app's `anchorMonth` (latest
month with transactions), so the just-completed month is simply `completedReportMonth(anchor)` =
`monthBefore(anchor)`. This is the same `< anchor` rule the surplus prompt already uses (§10b), now
shared with the recap push and reminder. Pure & db-free so the client reminder can import it; callers
pass the anchor (computed server-side).

### Recap push (no cloud cron — piggybacks the digest job)
`POST /api/digest` (the existing launchd job) computes the anchor from the flows and takes
`completedReportMonth(anchor)`; if that month has data it builds its recap, sends
`buildReportNotification(...)` (a fun graded payload, `url: /report?month=YYYY-MM`) via `sendPushToAll`,
and **returns early — the normal daily digest push is skipped that run**. Idempotency: it inserts-if-absent
into `month_report_pushes` (`ym` PK) before pushing, so it fires only on the **first run after the new
month's data lands** and later runs can't double-send; if already sent (or no data / push unconfigured)
it falls through to the normal daily digest. `GET /api/digest?month=YYYY-MM` returns the recap JSON for
previewing without pushing.

### In-app reminder (`app/components/ReportReminder.tsx`) — device-local, not db
The push is one-shot and easy to miss, so a dashboard banner (rendered from `app/page.tsx`) keeps
nagging on every visit until the recap is seen. The **month** to nag about is decided server-side
(`completedReportMonth(anchor)`, only if it has data) and passed in; what's been **seen** is purely
client-side — `localStorage[reportReminderSeen]` (key `REPORT_SEEN_KEY`) holds the last month the owner
cleared. Opening the recap (`ReportClient` writes the key) **or** tapping Dismiss clears it — so that
state is **per device**, not shared via the db. Read with `useSyncExternalStore` (server snapshot
`null`) so there's no hydration mismatch.

## 15b. Year in Review (`/report/year`)

The annual "special edition" of the monthly recap (§15, consultant report §B1): same chassis,
fully deterministic, built for the dinner-table reveal — but styled **90s Memphis/MTV** (teal /
hot-magenta / sunflower palette, flat bold borders, sticker-offset shadows, confetti backdrop) to
set it apart from the recap's 80s synthwave. Engine: `app/lib/yearReport.ts` (`buildYearReport`),
page `app/report/year/page.tsx` + `YearReportClient.tsx`, theme
`app/report/year/report-90s-theme.css` (scoped under `.report-90s`, redefines the same class
names/CSS vars as `report-theme.css` so components stay interchangeable). Default year = the most recent **completed** year (strictly before the anchor's
year); any year with data can be viewed via `?year=YYYY` — the in-progress year renders with a
"YTD, in progress" caveat and its anchor month excluded from best/worst-month picks.

### What it shows (for year `Y`)
- **Grade F→A+** (`gradeYear`) — five signals × weights (`YEAR_WEIGHTS`), same `letterFor` ladder
  as months: **year in the black** (25, scaled by `YEAR_NET_LEVEL_SCALE` when negative), **net vs
  last year** (25, `YEAR_NET_SWING_SCALE`, 0.5 neutral when no prior year), **moved to goals vs last
  year** (20, same ladder as the month rubric), **discretionary spend YoY** (15), **consistency**
  (15, share of settled months net-positive).
- **Money in / out / net** — `netOverRange` semantics summed over the calendar year, each with a
  YoY delta when the prior year has data.
- **The twelve rounds** — a per-month net bar strip (each bar deep-links to that month's recap),
  best month, toughest month, months in the black.
- **Category wins/slips** — top-3 discretionary YoY drops and rises (year-level version of the
  month deltas; same `DISCRETIONARY_EXCLUDE`, goal-spend credits netted out).
- **Top 10 merchants** (deep-link to filtered transactions), **biggest single splurge**
  (`isExcludedFromBiggest` applies), **subscriptions total** (`isRecurring` purchases),
  **no-spend days** (days through the last data day of the year with zero expense charges).
- **Money moved** — goal contributions in `Y` (savings+mortgage), the mortgage-only slice
  ("principal killed"), and TFSA / RESP contributions (`registered_contributions` where
  kind='contribution', grouped by account kind). Demo sessions report $0 for all ledger-backed
  figures (same guard as the month recap).
- **Net worth** — end-of-`Y` value (anchor month when in progress) and the change vs end of `Y−1`.
- Deterministic **quote of the year** (`quoteForYear`, prime-stride so it never collides with that
  year's monthly quotes) and a share one-liner.

### When a year is "done", push & reminder
Same posting argument as months: a transaction dated in the **new year** proves every prior-year
charge has posted, so `completedYearReportYear(anchor)` = the year before the anchor's
(`app/lib/reportSchedule.ts`). The daily digest job (§15) checks the year **before** the month
recap: on the first run after new-year data lands it pushes `buildYearReportNotification(...)`
(url `/report/year?year=YYYY`) and returns early (the December recap then goes out on the next
run). Idempotency reuses `month_report_pushes` with a **bare-YYYY key** — a year key can never
collide with a YYYY-MM month key. The dashboard banner (`YearReportReminder.tsx`) mirrors
`ReportReminder`: the due year is computed server-side, and "seen" lives in
`localStorage[yearReportReminderSeen]` (`YEAR_REPORT_SEEN_KEY`) — **per device**, cleared by opening
the review or tapping Dismiss.

## 17. Cash-flow Sankey (`/reports/cashflow`)

A Monarch-style Sankey on the Reports tab: **income sources → one central "Income" node →
spending categories**, answering "where did the money come from and where did it go?" in one
picture. Pure math in `app/lib/cashflow-sankey.ts` (`buildCashflowSankey`, fed by
`loadAllFlows()`); page `app/reports/cashflow/page.tsx`; client UI
`app/components/CashflowCharts.tsx` (URL-driven range + exclude-special filters, IncomeCharts
pattern) + the pure-SVG `app/components/charts/SankeyChart.tsx` (hover highlight/dim + floating
tooltip). **Clicking any node or ribbon opens a detail modal** listing that flow's transactions
(carried on each `SankeyEndpoint.txns`, biggest first; negative rows = refunds/reimbursements
netting against it), with a "View in Activity" deep-link for category nodes. The synthetic
Saved / From-savings nodes have no transactions — the modal instead explains they are the
income−spend gap for the period. Fully deterministic, read-only
(no new tables); demo mode works via the existing `loadAllFlows` branch.

- **Window**: `ReportRange` (`1|2|3|6|12|ytd|all`, default **3**), months from `monthsForRange`;
  or an **exact month** (`?month=YYYY-MM`, validated against `availableMonths`) which overrides
  the range — picked from an "Exact month…" dropdown next to the range buttons (choosing a range
  clears it).
- **Income side** = income-flow rows in **income-kind** categories only, grouped by the Income
  page's source lines (`incomeSourceOf`, now exported — self/partner salary, Family, Insurance,
  Benefits, Other). The Goal-Spend/reimbursement bucket is a wash, not income (same base as
  50/30/20 §8d).
- **Spending side** = per effective category: purchases + refunds netted, minus reimbursement
  `categoryCredits`, clamped ≥ 0 (matches `buildOverview` netting). Top 10 categories shown;
  the rest fold into "Other (N categories)". Transfers & card payments excluded as everywhere.
- **Balance node**: income > spend → a green **Saved** outflow (`#10b981`); spend > income →
  an amber **From savings** inflow (`#f59e0b`). So both sides always tie out and the headline
  stat cards (Income / Spending / Saved-or-Overspent, % of income) match the diagram.

### Digest run tracking, failure banner, retry (`app/lib/digest.ts` → `runDailyDigestJob`)
The recap-or-digest logic above (plus the daily push gating) lives in `runDailyDigestJob`, shared by
`POST /api/digest` (token-authed, the launchd runner) and the session-authed `retryDailyDigest` server
action (`app/actions/digest.ts`). Every attempt — success or thrown error — appends one row to
`digest_runs` (`status: 'ok'|'fail'`, `lastRunAt`, `error`); it's append-only history like `backup_runs`,
not a dedup table. If the route throws (e.g. a DB hiccup → 500), the failure is still recorded before
the error is re-thrown/returned, so the local launchd runner's own `notify()` (Mac banner, easy to miss)
isn't the only signal.

`app/page.tsx` reads the most recent `digest_runs` row; if `status === 'fail'` it adds a
"Daily digest failed" notification to the header bell (`NotificationBell`) with a **Retry**
button that calls `retryDailyDigest`, re-running the exact same
`runDailyDigestJob` path (no ingest token needed — the button is already behind the session cookie).
The banner clears once a run succeeds (`revalidatePath('/')`).

**Twice-weekly push gate (Mon + Thu):** the daily nudge stopped getting read, so the digest push
now goes out only on **Monday and Thursday** — `DIGEST_PUSH_WEEKDAYS = [1, 4]` / `isDigestPushDay()`
in `app/lib/digest.ts`, evaluated on the **UTC** weekday so it matches the `daily_digest_pushes`
UTC-date dedup key (the job runs ~11:15 Toronto, so UTC and local date agree). Only the *push* is
gated: the job still runs every day (event-triggered by the syncs) and still appends to `digest_runs`,
so a failure surfaces on the dashboard bell the day it happens, not up to three days later. A run
whose *previous* `digest_runs` row is `fail` bypasses the gate — that keeps the **Retry** button (and
recovery after an outage) working on any day. Month and Year recaps ignore the gate entirely: they're
one-shot, per-`ym` deduped, and shouldn't wait for a Thursday.

**Widened "$X new" window:** because a push now covers 3–4 days, `recentCharges` no longer looks back
a fixed 24h. `digestWindowStart()` reads the most recent `daily_digest_pushes.sentAt` — i.e. the last
push that actually went out — clamped to **at least 24h** (a same-day retry still shows the day's
charges) and **at most 8 days** (a long silence degrades to a sane window instead of a mega-digest).
The same window feeds the price-creep freshness match and the dashboard's "new charges" list
(`app/page.tsx` calls `recentCharges` with the same defaults), so the site and the push always agree.

**No-new-data override:** the daily push is normally skipped when `newSpend.count === 0` (nothing
discretionary to report). But if the *previous* `digest_runs` row is `status: 'fail'`, that gate is
bypassed — a run right after a failure pushes regardless of new spend, so a stale pipeline doesn't
compound into "also no notification today" once it's back up. This is also what makes Retry actually
send a push: the failed run it's reacting to *is* the previous row. (`allSyncsOk` and `pushConfigured()`
are **not** bypassed — a missing required sync or missing VAPID keys still skips.)

**Which syncs gate the push:** there are two gates with different strictness.
`runDailyDigestJob` (the Mon/Thu 11:15 fallback and manual Retry) pushes once the **digest-required** sources —
**Master** and **Amex** — are 'ok'-today (`DIGEST_REQUIRED_SOURCES` in `app/lib/sync.ts`, the
`requiredForDigest` subset of `SYNC_SOURCES`); a Scotia/Tangerine runner that dies without ever
reporting can't silence the day's notification. The *event-triggered* path (`maybeTriggerDigest`) is
stricter: it additionally waits until **every** source has finished attempting today (lastRunAt today,
'ok' **or** 'fail') before firing. Rationale: the push used to fire the moment Master+Amex were clean and
race the slower accounts — a Scotia batch landing minutes later (mortgage / property-tax rows, which
shrink the discretionary budget) changed the dashboard's pace % right after the notification reported a
different one. Waiting for the last runner makes the pushed numbers match the site. Flip a source's
`requiredForDigest` flag to change which sources can block the push outright.

### Event-triggered digest — don't wait for 11:15 (`maybeTriggerDigest`)
The launchd job (11:15, Mon + Thu only) is a fallback now, not the only trigger. It runs on the push
days; the event trigger below runs every day and is what a Mon/Thu push normally comes from. `maybeTriggerDigest` (`app/lib/digest.ts`)
is called from `next/server`'s `after()` — so it runs post-response and never adds latency — from the two
places a source can turn 'ok' in `sync_runs`:

- `POST /api/sync-status` (the automated per-bank runner reporting in), after **every** write — 'ok' or
  'fail'. A failed source has still *finished* for the day, and can be the last one the push is waiting on.
- `importCsv` (`app/actions/import.ts`), after a manual CSV upload's `clearSyncFailure` — this is what
  makes hand-fixing the one bank that failed automatically also trigger it, same day, no waiting.

**Manual import skips that day's auto-sync.** Because a manual upload stamps `sync_runs.lastSuccessAt`,
the Mac runner (`sync/lib/runner.ts` → `syncedToday`, via `GET /api/sync-status?source=…`) skips the
bank login for any source that already succeeded today (Mac local date). `--force` overrides; a failed
check falls through to a normal sync.

`maybeTriggerDigest` first checks `allSourcesFinishedToday()` (every source ran today, Master+Amex 'ok';
stricter than the Master+Amex-only `allSourcesSyncedToday()` gate `runDailyDigestJob` pushes behind — see
"Which syncs gate the push" above) and only calls `runDailyDigestJob` once that's true — so the earlier
syncs each morning are a cheap no-op, not repeated full digest computations. Because `dailyDigestPushes` dedups
per UTC date, whichever of these fires first on a push day (an event trigger, or the 11:15 fallback) is the
one that actually pushes; the rest — and every run on a non-push day — just record another `digest_runs` row. Errors are swallowed at the call site
— `runDailyDigestJob`'s own try/catch already logs them to `digest_runs` for the dashboard banner.

Run after pulling this change: `npm run db:push` (adds `month_report_pushes`, `digest_runs`).

### Mid-month category pace alerts (§B5-pace, `app/lib/pace-alerts.ts`)
Folded into the daily digest (no separate push). `computePaceAlerts(budget)` — pure & db-free over
the already-computed `BudgetData` — flags a category as **running hot** when its run-rate month-end
projection (`currentMonthActual / anchorAsOfDay × daysInMonth`) overshoots its goal by
**≥ 20%** (`HOT_THRESHOLD`). Only discretionary categories with a goal > 0 qualify (fixed categories
are bills); the check runs only on days **5–27** of the month (run-rate is noise earlier, not
actionable later — the recap covers month-end).

- **Notification**: one compact body line, phone-truncation friendly: `🔥 Groceries +30% · Dining +22%`
  (max 3 names). Pace alerts set the digest's ⚠ alert flag and count as "news" for the no-new-data gate.
- **Hysteresis (don't nag daily)**: `pace_alert_pushes` (`ym` + `category_id` unique, `spent_at_push`,
  `over_pct`) stores the MTD spend at the moment a category was last pushed. A hot category re-alerts
  **only when its MTD spend has grown past `spent_at_push`** — so "+30%" yesterday stays silent today,
  but a new grocery run (even to just +31%) alerts again. If the pace cools below threshold and later
  re-crosses with new spend, it alerts again. Rows are written only when a push actually sends
  (a deduped/skipped run stays eligible tomorrow); rows for past months are inert.
- **Tap → dashboard modal**: when the digest carries pace alerts its push URL is `/?paceAlert=1`;
  `app/page.tsx` sees the param and renders `PaceAlertModal` over the normal dashboard with the
  **live** hot list (no hysteresis — the modal shows everything currently hot): spent so far, goal,
  projected month-end, +% over, and the $/day for the remaining days that would land on goal, plus a
  per-category Activity deep-link. Closing strips the param (`router.replace`), leaving the dashboard.

Run after pulling this change: `npm run db:push` (adds `pace_alert_pushes`).

---

## 18. Subscription price-creep watchdog (`/reports/subscriptions`)

`app/lib/subscription-watch.ts` — pure & db-free over `loadAllFlows`, shared by the dashboard
insight card, the daily digest push, and the `/reports/subscriptions` page (a "Subscriptions"
tab under Reports).

**Candidate set.** A "subscription" is any merchant with at least one recurring-flagged expense
charge (per-txn `is_recurring` override or the merchant's `default_recurring`) — i.e. exactly
what the owner marks as recurring on the Merchants page. Its charge history is the per-month
positive expense total (one occurrence per posting month, cents-exact). Cadence is inferred from
the median month-gap between occurrences (1 → monthly, 3 → quarterly, ≥11 → annual, else
periodic), same heuristic as projection-rule suggestions (§8c).

**Yearly declaration (`merchants.recurring_annual`).** Inference can't tell "yearly bill" from
"lapsed monthly sub" until two renewals exist, so annual is owner-declared: on the Activity page,
marking a transaction as ↻ Subscription reveals a **"1y yearly"** toggle beside it (a merchant-level
flag; the row shows a small `1y` chip next to ↻). A declared-annual merchant is forced to
cadence=annual/gap=12 — so it stays *active* for 12 months after a charge instead of looking
cancelled, its monthly-equivalent is price÷12, its price-stability window is the annual one below,
and the §7 "didn't appear this period" subscription check skips it. Weekly/monthly/quarterly stay
inferred on purpose (they have plenty of data points).

**The alert rule (deterministic).** A warning fires only when a *stable* price *changes*:

- **Stable** = the occurrences immediately before the latest one all posted the *same* amount —
  **3 in a row** for monthly/quarterly/periodic; **2 in a row for annual** (or the single prior
  charge when only one year of history exists, so a yearly renewal that jumps still warns).
- Variable-priced subscriptions (FX-priced, usage-based — no stable streak) therefore **never
  alert**, by design.
- The alert **clears itself** once the next charge posts: the streak restarts at the new amount,
  so a confirmed new price is just the new normal.
- Alerts are annualized (`delta × charges/year`) — that's the number shown everywhere.
- Only *active* subscriptions alert (last seen within one cadence gap of the newest data month).

**"Not a real increase" dismissal (`subscription_alert_dismissals`).** Some price "changes" are
spurious — most commonly a merchant charged twice/thrice in one month because of how a payment is
scheduled, which inflates that month's per-month total and looks like a hike. The owner can mark an
alert **"not a real increase"** (a button on the `/reports/subscriptions` review list). This stores
**one row per merchant** with the exact change dismissed: `since_ym` (the month the flagged price
posted) + `amount` (that flagged total, cents-exact). The alert is suppressed — dropped from the
review list, the dashboard card, the digest push, and the "price changes in 12 mo" count — **only
while it still matches that signature**. Because a genuine *later* change posts in a different month
(or at a different amount), it produces a new signature and alerts again; the dismissal is not a
blanket "ignore this merchant" mute. Dismissed changes are listed under **"Ignored price changes"**
with an **Undo** (deletes the row). `buildSubscriptionWatch(all, dismissals)` takes the rows and
exposes `row.dismissedAlert` for the suppressed change; the load/dismiss/undo server actions live in
`app/actions/subscriptions.ts`.

**Surfaces.**
- **Dashboard**: first insight card (`warn` tone for increases, `good` for drops), linking to
  `/reports/subscriptions`. Shows as long as the changed charge is the latest occurrence.
- **Daily digest push**: a body line per change (`Netflix ↑ $16.99 → $20.99 (+$48/yr)`), only
  when the changed charge was imported in the last ~24h — so it pushes **once per price change**
  (the per-day dedup and this freshness window make repeats impossible). Price alerts count as
  "news" for the push gate (new subscription spend alone won't be suppressed as a no-spend day)
  and set the digest's ⚠ alert flag. The freshness match uses the *unfiltered* recent-charge
  list, because subscriptions with projection rules are "unavoidable" and excluded from the
  discretionary `newSpend` list.
- **`/reports/subscriptions`**: KPI tiles (monthly load = Σ active monthly-equivalents, per-year
  total, active count, price changes in 12 mo), a review list of open alerts, a 12-month actual
  subscription-spend line (annual bills show as spikes), a per-year cost bar list, and a table of
  every recurring merchant — current price, step-line price-history sparkline, monthly/annual
  equivalent, last-charged month, and status (Stable / Variable price / Price increase / Not
  seen). Inactive subs are listed dimmed at the bottom.

## 18b. Annual-subscription renewal warning (`app/lib/renewal-watch.ts`)

A separate, simpler watchdog from the price-creep one above. An owner-declared **yearly**
subscription (`merchants.recurring_annual`, §18) charges once a year, and it's easy to forget to
cancel before the renewal hits. This surfaces a **dashboard banner ~1 month before** the yearly
charge is due so the owner can decide to keep or cancel.

**Rule (deterministic, real calendar time — not the data anchor).** Candidates are recurring,
declared-annual merchants. The **renewal date = the merchant's latest charge date + 12 months**.
A warning fires when the renewal is within the next `WINDOW_DAYS` (31), with a `GRACE_DAYS` (7)
grace on the past side so a just-lapsed renewal whose charge hasn't posted yet still shows. Once
the yearly charge posts, the latest charge date advances, the renewal jumps ~12 months out, and
the warning clears on its own. Warnings are sorted soonest-first; the shown amount is the last
yearly total (same-day split rows summed).

**Dismissal (`subscription_renewal_dismissals`).** The owner can **dismiss** a warning — the
banner persists in the **DB, not device-local**, so it stays gone across devices. One row per
merchant stores the dismissed **renewal cycle** (`renewal_ym`, the YYYY-MM the renewal falls in).
Because next year's renewal is a different `renewal_ym`, the dismissal is not a permanent mute — it
warns again each cycle. Load/dismiss server actions live in `app/actions/subscriptions.ts`
(`loadRenewalDismissals`, `dismissRenewalWarning`); the banner is `RenewalWarningBanner`. Demo
sessions skip it. This warning is dashboard-only — no digest push.

## 19. Bills & recurring calendar (`app/lib/bill-calendar.ts`)

A dashboard month-calendar (Overview, above the Goals summary) answering *"what's hitting this
month and when?"*. It is a **new lens over existing data** — no new bill declarations. Pure &
db-free like projection.ts; the dashboard passes the selected month, so the month dropdown moves
the calendar too. Desktop renders a 7-column month grid; mobile renders an agenda list.

**What counts as a bill (in order, deduped by merchant):**
1. **Fixed-category merchants** (`FIXED_CATEGORIES` = Home: Mortgage, Property Tax, Hydro,
   Water…) — each merchant with ≥2 active months becomes its own bill with a synthetic rule
   (cadence from the median month-gap; amount mode `seasonal` when monthly with CV > 0.25, else
   `average` — the same heuristics as rule suggestions). Merchants that also have a real
   projection rule are skipped (the rule wins).
2. **Every enabled projection rule** (§8b) — insurance, phone, subscriptions, and manual
   E-Transfer bills (trailer storage) once the owner confirms them as rules on Budget › Bills.
3. **"Credit card payment" pseudo-bill** (`billKey: 'cc'`): bank-side `is_payment` rows toward
   tracked cards are excluded from `loadAllFlows`, so `loadCcPaymentHistory` (app/actions/bills.ts)
   feeds them in separately. Needs ≥2 past months of payments to project. The **expected amount**
   is what's actually owed right now — `loadCcExpectedPayment` = outstanding per card since its
   last payment (§14's `loadOutstandingByCard`) + the §14 pending-charges buffer — because past
   payments are lumpy and their average badly misestimates the next one. The 3-month payment mean
   is only the fallback when no live balance is available (e.g. demo). Cashback redemptions
   ("CashBack / Remises") are statement credits, never `is_payment`.

**Day & amount.** The exact due date isn't knowable from statements, so each bill sits on its
**most common posting day-of-month** (mode over the last 12 occurrences, ties to the most
recent). Amounts come from the projection engine (`projectedAmountForMonth`); once the real
transaction posts, the **actual total and actual day replace the projection**.

**Status per bill:** `paid` (actual posted this month) · `due` (expected day still ahead of
today) · `missed` (expected day passed, nothing posted — the per-bill "didn't appear" check).
Header shows Σ paid and Σ still-to-come — **excluding the CC payment pseudo-bill**, which stays
on the grid but repays card spending (including card-billed bills above), so counting it would
double-count. Each bill deep-links to its merchant's transactions.

**Paydays.** Actual income posts are marked (💰) on their real days; monthly income merchants
(median gap = 1, ≥2 months) not yet posted are projected onto their most common day. Income in
`EXCLUDED_INCOME_CATEGORIES` (Insurance, Dental — claim payouts) or credited against an
expense-kind category (a category credit) is never a payday: reimbursements are unpredictable,
so they don't appear on the calendar at all.

**Due-soon banner (`BillReminderBanner`, real calendar time).** A top-of-dashboard warning for
bills with status `due` within `BILL_WARN_DAYS` (2) of today, scanning the current **and next**
month so a bill due on the 1st warns from the 29th/30th. It clears on its own when the payment
posts. **Dismissal (`bill_reminder_dismissals`)** is DB-persisted (cross-device): one row per
`bill_key` (`m:<merchantId>` or `cc`) storing the dismissed cycle (`due_ym`) — next month's cycle
warns again. Server actions in `app/actions/bills.ts`. Demo sessions show the calendar but skip
the banner. Dashboard-only — no digest push.

## 20. Retirement Consultant (`/accounts/retirement`)

A deterministic, deeply personalized retirement plan for the Toronto family — an
independent mini-site inside **Accounts**. **No AI/LLM at runtime**: the engine is pure
year-by-year math over data the app already has, plus a small set of owner-editable
parameters. The "consultant" = the engine + curated defaults + plain-language verdict
strings. Spec: `RETIREMENT_PLAN.md`. Files:

- `app/lib/canada-rules.ts` — constants + pure calculators for CPP / OAS / HOOPP /
  RRIF minimums / Ontario+federal tax with pension splitting / RRSP limits / RDSP grants
  / ODSP / Canada Disability Benefit. Every table carries `RULES_LAST_VERIFIED` and the
  UI shows a "rules last verified" note.
- `app/lib/retirement.ts` — **the engine**. `buildRetirementPlan(inputs, params) →
  PlanResult`, 100% pure/db-free. One loop age-now→95, nominal internally, deflated for
  display. Two passes: baseline + a deterministic historical-crisis pass (the chart's
  shaded cone, with post-crash recovery years at ~+12% equity). Accumulation
  (contributions + employer match `employerMatchRate` + glidepath returns), then
  decumulation in order: guaranteed income (HOOPP+bridge, CPP, OAS) → RRSP/RRIF meltdown
  (RRIF minimum enforced at 71; a forced minimum above the year's need is reinvested,
  never dropped) → TFSA (floored, never drawn below zero) → non-reg/house proceeds.
  **Selling the house is never free**: `sellHouseReplacement` is `'condo'` (default —
  `downsizeFraction` of the proceeds buys the condo, `condoFeesMonthly` joins the spend)
  or `'rent'` (all proceeds invested, `rentMonthly` joins the spend); the Needed curve
  carries the same post-sale housing cost.
  Key conventions (reviewed 2026-07-20): CPP earnings STOP at retirement (zero years pad
  both ends of the contributory period, so early retirement lowers CPP); HOOPP is fully
  inflation-indexed to the retirement year, then at 75%-of-CPI; the hero/waterfall show
  **steady-state after-tax** income (CPP/OAS at their start ages plus a sustainable
  ~3%-real annuity of retirement-year capital, minus estimated tax) — the pre-CPP bridge
  shows up in `drawPhases`, and `survivesToPlanEnd` distinguishes "lasts to 95" from a
  negative early-years gap; the chart's "Needed" line is a savings TRAJECTORY before the
  retirement age (required-at-retirement discounted back net of planned contributions),
  and PV of the after-tax, withdrawal-grossed-up gap after it.
- `app/lib/retirement-defaults.ts` — `computeDefaults(derived) → RetirementParams`, the
  "consultant chooses the numbers" layer, incl. the three lifestyle tiers derived from
  **their real category averages** (Essentials / Today's Life / Snowbird Dream).
- `app/lib/retirement-advice.ts` — rule-generated advice cards (RDSP #1, too-conservative
  mix with the dollar drag, gap fix, ahead-of-plan, crash test, mortgage redirect), each
  with a computed dollar impact. The first card's headline feeds the hero verdict.
- `app/actions/retirement.ts` — `loadRetirementData` (assembles derived inputs from the
  existing loaders, runs the engine once), `saveParams`/`resetParams` (override jsonb),
  `saveRrspBalance`. All mutations `requireAuth()`; loaders branch on `isDemoSession()`.
- UI: `app/accounts/retirement/page.tsx` (server) + `app/components/RetirementPlan.tsx`
  (client, recomputes the engine live on every slider change) + the centerpiece
  `app/components/charts/RetirementChart.tsx`. A **live-impact readout** compares the
  previewed params against the saved baseline plan: a "What your changes do" panel at the
  top of the Assumptions & controls drawer (retire year/age, after-tax income, surplus/
  shortfall, earliest retirement age, lasts-to-plan-end, crash test — only changed rows
  shown) plus a one-line delta in the sticky Save bar. All display is today's dollars.

### Derived inputs (all read-only, recomputed every load — recompute-on-import for free)
- **Salaries**: `Salary`-category income split by bank (Tangerine = self, Scotia =
  partner), trailing 12 complete months, **grossed up** via the Ontario tax reverse-lookup
  (`grossUpFromNet`) because CPP/HOOPP run on gross.
- **Spending baseline**: trailing-12-complete-month category averages (special excluded),
  Home split into its mortgage portion (`projectMortgage.regularPayment`, dies at payoff)
  vs. the rest.
- **TFSA / DC**: latest `holding_snapshots` per registered account (TFSA kind → TFSA line).
- **Mortgage**: payoff year + regular payment from `loadMortgageProjection`.
- **RRSP balances**: `registered_accounts` (kind `rrsp`, `owner` self/partner) + a manual
  `holding_snapshots` row (`totalValueCad` only, no positions). This means the RRSP flows
  into the **Net worth** card's investments total automatically (the net-worth query already
  sums all non-archived registered accounts) — no separate wiring — and future T4/statement
  ingestion gets RRSP for free.

### Parameters & storage
`retirement_settings` is a **singleton jsonb of OVERRIDES ONLY** — an absent key = the
engine default from `computeDefaults`, so "Restore defaults" = clear the jsonb and future
default improvements flow through. The client works in play mode: changes preview live and
never persist until **Save** (which sends only the keys that differ from defaults);
**Discard** reverts to the saved set; **Restore defaults** deletes overrides. `saveParams`
sanitizes to a known key whitelist. **Basic** controls are always visible; **Advanced**
(returns, CPP/OAS ages, HOOPP, glidepath, crises, the son's RDSP/estate) is hidden behind
a toggle ("the wife doesn't need to see these").

### Privacy (repo is public)
No personal values in any committed file. Birthdates/names come from `.env.local`
(`OWNER_BIRTHDATE`, `PARTNER_BIRTHDATE`, `SELF_NAME`, `PARTNER_NAME`, optional
`KID1_NAME`/`KID2_NAME` defaulting to "your son"/"your other kid"). RRSP balances live only
in the DB. Demo (`demoRetirementData`) runs fully-synthetic inputs through the same engine.

### ⚠️ VERIFY-list (best-known 2026 figures — confirm against current publications)
The constants in `canada-rules.ts` are best-known as of `RULES_LAST_VERIFIED` (2026-07), not
authoritative. Re-check against CRA / Service Canada / HOOPP before trusting: **YMPE/YAMPE
table + max CPP at 65, OAS full monthly + clawback (recovery-tax) threshold, TFSA 2026 limit,
RRSP dollar limit, RRIF minimum-factor table, RDSP (CDSG) grant tiers + CDSB, ODSP single
rate, Canada Disability Benefit, Ontario + federal tax brackets / basic personal amounts /
age + pension credits.** CPP is reconstructed from two salary points, not the real Record of
Earnings (a My Service Canada override is a future param); HOOPP ignores service buybacks; tax
is simplified (no surtax, no dividend credits). A planning model, not advice.

### Sanity checks (no test runner in this repo)
`npx tsx scripts/check-canada-rules.ts` and `npx tsx scripts/check-retirement.ts` assert
golden-value plausibility bands over the pure math (CPP/OAS/HOOPP/tax/RRIF and the year-by-year
plan). Run them after touching either engine file.

---

## 22. Planned splits — "future custom imports" (`/transactions/planned`)

Some purchases are wrong the moment they post: a **$500 Amazon gift card bought at Metro**
alongside the groceries imports as one Metro charge in *Groceries*. Fixing it by hand means
waiting days for the statement and remembering to do it. A **planned split** is written
*before* the charge arrives — at the till, from the phone — and the next import applies it.

**Where:** Activity › Planned (`/transactions/planned`, own nav entry, in the mobile bottom
bar). Table `planned_splits`; CRUD in `app/actions/planned-splits.ts`; matching in
`app/lib/planned-splits.ts` (auth-free — the importer also runs from the API-token sync path).

### A rule
| Field | Meaning |
| --- | --- |
| Place | Merchant to watch. Picked from the payee list (`merchant_id`) or typed (`merchant_label`), so a rule can name a merchant that doesn't exist yet. A charge matches when its payee **is the picked one or has that name** (case-insensitive): the list shows names only and two payees can share one, so a rule pinned to a stray second "Metro" used to never fire. `matchesPlace` in `app/lib/planned-split-match.ts` (unit-tested). |
| Match part of the name | `match_mode = 'contains'`: the text only has to appear in the payee **or** the raw statement line, for when the posted name is unknown ("Costco" catches "COSTCO TIRE #12", "Costco.ca"). A contains rule is never pinned to a `merchant_id`. |
| Only if more than | Optional floor: ignore smaller charges at that place. Defaults to the split amount (0 for a goal-balance rule, so pair it with a floor to stay safe). |
| Split off | The amount to carve out. Null when *Use the goal's balance* is on. |
| Use the goal's balance | `use_goal_balance`: the amount is decided at import time — the savings goal's whole current value, capped by what the charge still has. Under-funded goal → it pays what it can and the rest stays on the bill. Savings goals only (a gift card is credited by a split, never drained). On apply, the amount actually taken is written back to `split_amount` so the confirmation can name it. |
| Call it | Name of the carved-out part (merchant + note), e.g. "Amazon gift card". |
| Category | Category for the carved-out part. Blank keeps the merchant's. |
| The rest goes to | Optional `remainder_category_id`: category for what stays on the parent charge, because the leftover often isn't what the payee usually means either (the $200 left of a $1,200 Costco tire bill is *Auto*, not *Groceries*). Only applied when there **is** a remainder. |
| Goal or gift card | Optional. A **savings goal** pays for the carved-out part; a **gift card** (§10c) is *credited* by it instead — the split's own row becomes the card's load. |

### Matching (end of `ingestStatement`, after the amount rules)
Over the rows **just inserted**: `flow = expense`, not a payment, positive amount, merchant
matches, and `|amount| ≥ max(minAmount, splitAmount)`. The **oldest** matching charge wins.

**Several rules can hit the same bill** — one Metro run can hide a $100 gift card *and* a $30
shirt, each with its own category and its own (or no) goal. Rules are applied oldest-first and
each peels off what the charge still has **left**; the "only if more than" floor is always read
against the charge **as imported**. A charge already partly split must keep a remainder, so only
a whole untouched charge can be consumed exactly. Then, per rule:

**Worked example — $1,200 of tires at Costco, $1,000 of it from the Car goal.** Rule 1: place
"Costco" *matching part of the name*, over $500, use the Car goal's balance, call it "Tires",
category Auto, rest → Auto. That alone gives a $1,000 Auto row paid from the goal and leaves
$200 of Auto on the bill. Want the leftover split too? Add rule 2 on the same bill for $100 →
Auto and set rule 1's "rest goes to" to Groceries instead.

- **Remainder > 0** → peel the split amount into a child transaction (`split_parent_id`,
  reusing an existing merchant with that name, no `merchant_rule` — it stays a one-off) and
  reduce the parent. Same shape as a manual split, so totals never double-count.
- **Charge equals the split** → relabel the row in place (a split must leave a remainder).
- **Savings goal set** → the carved-out part is paid from the goal: a negative `contribution`
  plus the offsetting `manual`/`income` "Goal spend" row, `spent_on_transaction_id` = the part.
  Identical to `payTransactionFromGoal`, so the Activity row shows "paid from <goal>" with an
  undo. Capped at what the goal holds; skips the optional per-goal push.
- **Gift card set** (`kind = 'giftcard'`, `loadOntoGiftCard`) → the opposite: the carved-out row
  is flipped to `flow = 'transfer'`, **recategorised to `Transfer`** (the rule's own category is
  ignored, and the form hides the field — this row is an internal move, and what the money was
  really for is decided later by `spendFromGiftCard`; unlike `loadGiftCard` there is no imported
  category to preserve, because the row was created by the rule), and the card is **credited**
  with the amount. This is the
  $500-Amazon-card-inside-the-Metro-bill case end to end — the money leaves spending now and
  comes back, categorised, when the card is actually used (§10c). Spending savings for it would
  be wrong: nothing was ever set aside.

The rule then flips to `status = 'applied'` (with `applied_at` + `applied_transaction_id`) — it
is **not** deleted, because it doubles as the confirmation.

### Dashboard feedback (`PlannedSplitBanner`)
- **Applied** → green "split $X out of your Metro charge as …". **Dismiss deletes the rule**
  (it's done).
- **Pending ≥ 7 days** (`PLANNED_SPLIT_STALE_DAYS`) → amber "still waiting … nothing matched",
  so a typo'd payee or a charge that never posted doesn't sit unnoticed. **Dismiss only mutes
  the warning** (`dismissed_at`); the rule keeps watching.

Dismissals live in the DB, never localStorage, so they clear on every device. Editing a rule
resets it to pending and clears the dismissal — a fixed rule should fire on the next import.

## 23. Aparecida (`/aparecida`)

A fully isolated, read-only ledger for a family member's Brazilian credit card (BRL), whose
money someone else manages day-to-day — this section only exists so the owner can keep an eye
on it. It does **not** participate in anything above: no shared categories/merchants/
transactions table, no analytics, no budget/goals/insights. Everything lives in
`aparecida_transactions` + `aparecida_imports` (`db/schema.ts`), `app/lib/aparecida.ts` (fixed
Portuguese category list + BRL formatting), and `app/components/AparecidaManager.tsx`.

The only writer is `npm run aparecida:import` (`scripts/aparecida-import.ts`): it reads every
`*.pdf` in `Brasil/aparecida/` (gitignored — real name/address printed on the statements),
shells out to `claude -p --model sonnet --effort low` per file to read the PDF and extract line
items as JSON (date, description, amount, installment, category, aiFeedback), then inserts them,
deduped by a hash of filename+date+description+amount. Already-imported filenames (tracked in
`aparecida_imports`) are skipped for extraction, so re-running after dropping a new month's
statement in the folder only processes what's new — but the script still does two backfill
passes over already-imported statements every run: it stores the original PDF bytes
(base64, `aparecida_imports.pdf_base64`) if missing, and generates `ai_feedback` for any
transaction row that doesn't have one yet, so both are safe to add retroactively.

**AI merchant feedback (`aparecida_transactions.ai_feedback`)** — a one-sentence, Portuguese,
model-written note about the merchant (what kind of business it is, and whether it looks
legit), generated once via `--allowedTools WebSearch` either during extraction (new statements)
or by the `runClaudeFeedbackBackfill` pass (existing statements missing it, batched by unique
description within a statement). Generated only at import time, never at request time — the app
stays deterministic everywhere else. Always rendered in the UI labeled "Gerado por IA"
(`AparecidaTransactionModal.tsx`) so it's never mistaken for a stated fact.

**Original PDF access** — `aparecida_imports.pdf_base64` holds the full statement so it can be
opened/downloaded from the deployed app (Neon-hosted; `Brasil/aparecida/` only exists on
whichever machine ran the import). Served by `GET /api/aparecida/statement/[filename]`
(`?download=1` forces a save-as); not whitelisted in `proxy.ts`, so it requires the normal
session cookie like every other route.

**Owner override (`aparecida_transactions.not_suspicious`)** — a manual "não é suspeito" toggle
(`setAparecidaNotSuspicious` in `app/actions/aparecida.ts`). It's per-row in the DB, but
`detectAnomalies()` applies it **vendor-wide**: dismissing any one charge from a merchant
collects every `description` with `not_suspicious = true` into a set, and every transaction
whose `description` is in that set gets zero flags — the whole vendor drops out of "Fora do
padrão", not just the row that was clicked. Set from the row itself or from inside the detail
modal ("Não é suspeito (esse estabelecimento)"); flips back with the same control on the
originally-dismissed row.

### "Fora do padrão" — anomaly flags

`detectAnomalies()` (`app/lib/aparecida.ts`) is a purely deterministic, statistics-only pass
over the imported rows — no model call at request time, consistent with the app staying fully
deterministic everywhere except the PDF-extraction step above. It flags a transaction when:

- **`high_category_amount`** — amount is more than 2.5 standard deviations above its category's
  mean (category needs ≥4 samples for this to mean anything).
- **`high_overall_amount`** — fallback for thin categories: amount > 6× the overall median.
- **`new_merchant_high_value`** — this exact description text has never appeared before *and*
  the amount is > 3× the overall median (catches one-off big-ticket purchases, including each
  leg of an unfamiliar installment plan, since each month's line differs by its "N/06" suffix).
- **`unusual_city`** — the trailing city token (statements print e.g. "ATACAREJO ... RECIFE")
  differs from her dominant city, once that dominant city has ≥10 sightings. Online-payment
  processors (Mercado Pago `MP*…`, `MERCADOLIVRE*…`) print their own registered city, so this
  also catches "unfamiliar online order" as a side effect — a feature, not a bug, for the goal
  of "what's worth a second look." Never fires for `RECIFE_METRO_CITIES` (Recife, Olinda,
  Paulista, Camaragibe, Jaboatão dos Guararapes, Igarassu, Ipojuca, Abreu e Lima, Cabo de Santo
  Agostinho, São Lourenço da Mata) — she lives in Recife, so anywhere in that metro area is
  normal and not a location-based lead.
- **`possible_duplicate`** — the same date + description + amount appears more than once (both
  occurrences get flagged).

`MIN_FLAG_AMOUNT` (R$50) suppresses amount-based flags on trivial charges; the "Fora do padrão"
card title states this threshold directly (`Fora do padrão (acima de R$ 50,00)`). Any
transaction whose `description` was dismissed via the owner override, above, gets zero flags
regardless of the above. The "Fora do padrão" card on `/aparecida` lists every flagged row, worst-first (most flags, then
most recent); these are leads for a human to eyeball, not conclusions. Every row — flagged or
not — can be opened in a detail modal (`AparecidaTransactionModal.tsx`) showing every field
untruncated, the AI merchant note, links to open/download the original PDF, and a "ver todas as
compras deste estabelecimento" shortcut that closes the modal and filters the page down to that
exact `description`. The page itself has a "Filtros" card (month, category, free-text search
over description) — the establishment shortcut just sets the search box.

## 24. Amex Cobalt vs Rogers World Elite "worth it?" (`app/lib/amex-cobalt.ts`, `app/lib/amex-cobalt-core.ts`)

A deterministic keep-or-switch model comparing the Amex Cobalt (points, $15.99/mo fee) against the
no-fee Rogers Bank Mastercard World Elite (flat cash back) already sitting in the wallet — the real
opportunity cost, not just "is $15.99 covered". Shown as a compact widget on the dashboard
(`CobaltOverviewCard`, anchor `#amex-cobalt-worth-it`) and in full on the Accounts › Amex Cobalt tab
(`/accounts/cobalt`, `CobaltAnalysis`). No AI involved — pure arithmetic over real spend, same as
every other analytics page.

- **Split across two files**: `amex-cobalt-core.ts` holds the pure, client-safe math (tier
  classification, ¢/point re-pricing, the Cobalt-vs-Rogers comparison) so the Accounts tab's slider
  can recompute on every tick with no server round trip. `amex-cobalt.ts` holds the DB-touching
  bucketing (`computeCobaltPoints`, `computeRogersSpend`) — it imports `app/lib/analytics.ts`,
  which pulls in `next/headers` via `demo.ts`, so it must never be imported from a `'use client'`
  component (only the core file may be).
- **Scope**: looks at up to the trailing 12 complete months of *all* purchase spend (every card,
  not just Amex) — the question is what spend *would* earn on either card, not just what's
  currently on Amex. Annualizes using the actual number of distinct months observed so a younger
  ledger still produces a fair yearly estimate. Both cards' figures are computed over the identical
  window so the comparison is apples-to-apples.
- **Which rows count** (`cardEligiblePurchases`) is deliberately **not** "the expense flow", because
  of gift cards (§10c). Rewards follow the *card swipe*, not the budgeting treatment:
  - **Gift-card loads are included** even though `loadGiftCard` flips them to `flow = 'transfer'`.
    Buying a $100 Amazon card at Metro is a real $100 swipe at a supermarket and earns 5x, whatever
    the app later does with the row. Their ids come from `loadCardRewardContext`
    (`app/actions/amex-cobalt.ts`), which also supplies the country map.
  - **`source === 'manual'` rows are excluded** — gift-card *spends* (`goal:…:giftspend:…`) and
    goal-funding offsets are app-generated. Paying with gift-card balance at the till involves no
    card, so it earns nothing; counting it would both double-count the original load and invent
    rewards from nothing.
  - **Bank rows (`tangerine`, `scotia`) are excluded** — `REWARD_EARNING_SOURCES` limits this whole
    feature to `master` and `amex`. Chequing/debit activity earns no points and no cash back, and no
    scenario on this page moves it onto a card. Keeping it in was actively misleading: bank rows
    carry no card last-4, so §26 attributed *every* one of them to `self` and badly skewed the
    per-cardholder split (in the owner's data, ~$59k/yr of Scotia debit landing on one side). This
    is the source-of-truth filter for §24, §25 and §26 alike.
  - Ordinary transfers (CC payments, inter-account moves) stay excluded.
- **Cobalt earn tiers** (`classifyCobaltTier`, matched by merchant-name keyword lists kept in the
  file, same spirit as `BIGGEST_PURCHASE_EXCLUDE_MERCHANTS`):
  - **5x — Groceries**: merchant name matches `metro`, `freshco`, `food basics`, or an explicit
    `gift card` / `giftcard` label. **Amazon is deliberately absent** — an amazon.ca order is not a
    grocery run and earns the base 1x. What earns 5x is buying an Amazon *gift card* at the
    supermarket till, and that charge already posts under the supermarket's own name, so it matches
    there. (It was briefly mis-modelled as "any Amazon charge = 5x"; the owner clarified the real
    mechanic — gift card bought at the supermarket, then split onto a gift-card goal, §10c/§22 — so
    only the supermarket swipe earns the multiplier.) The `gift card` keywords exist solely to catch
    a split part the owner relabelled; per the owner, gift cards here are always bought at a
    supermarket.
    Oddbunch (grocery-delivery box) is in the list; Walmart, LCBO and Dollarama are deliberately
    **not** — the rewards statements show all three at a flat 1x.
  - **5x — Eats & drinks**: effective category is `Dining`. Keyed off the category, not a merchant
    list: restaurants are too long a tail to enumerate and the ledger already classifies them.
  - **Both 5x tiers are Canada-only.** A known-foreign purchase (`isForeign`, from the Master-format
    merchant country code) falls to 1x. Amex rows carry no country code, so foreign Amex dining is
    caught only by the ledger filing those trips under `Travel` rather than `Dining`.
  - **3x — Streaming**: merchant name matches a curated streaming-service list (Netflix, Spotify,
    Disney+, Crave, Prime Video, Apple TV+, YouTube Premium, …) **and** the effective category is
    `Subscriptions` — so phone/internet bills that also live in Subscriptions (Koodo, Fido,
    Distributel, §4) don't get the multiplier.
  - **2x — Gas / transit / rideshare**: merchant name matches known gas stations (Petro-Canada,
    Esso, Shell, Circle K, Costco Gas, …) or transit/rideshare (Presto, GO/Union, TTC, Uber, Lyft).
    **Travel is not in this tier** — airlines, hotels, Airbnb and intercity rail all earn 1x.
  - **1x — everything else**, including all travel and all foreign spend.
  - **0x — the membership fee** (`earnsNoPoints`). It posts as an ordinary Amex charge but earns
    nothing, and is already modelled as `annualFee`, so it is dropped before bucketing.
  - **Calibration**: the tiers above were reconciled against the owner's real Membership Rewards
    statements (Jan–Aug 2026, exported per month). August 2026 matches to the point (1,995) and
    July to within 1; April is 33 low, entirely a single PayPal hold Amex paid 2x. Before this
    calibration the model was ~20% low: it had no eats tier, paid travel 2x, missed Oddbunch, and
    counted the fee as spend. If the earn rules are ever re-checked, re-export a month and redo
    this comparison rather than reasoning from the card's marketing copy.
  - Keywords match on **word boundaries** (precompiled regexes), never raw substrings. Plain
    `includes` had `mobil` matching "Fido Mobile"/"Koodo Mobility" — filing phone bills as 2x gas —
    plus `max` matching "Maxi" and `esso` matching "espresso". Keep any new keyword safe under
    `\b…\b` (this is why the phone-bill list below carries "bell canada"/"bell mobility" rather than
    a bare "bell", which would match Taco Bell and Campbell).
- **Cobalt point value**: Membership Rewards points are re-priced by an adjustable ¢/point slider
  on the Accounts tab (default **1.0¢**, range 0.5¢–1.5¢ reflecting statement-credit vs. best-case
  transfer-partner redemptions). `computeCobaltPoints` buckets raw point totals once (independent
  of the price assumption); `valueFromPoints` re-prices them.
- **Rogers cash back** — bucketed server-side by `computeRogersSpend` (raw spend only, independent
  of rates — same points/value split as Cobalt) and priced by the client-safe `cashbackFromSpend`.
  Corrected after the owner caught a mismodel against the card's actual terms screenshot: the "2%"
  is a **whole-card rate upgrade**, not a merchant-specific earn bonus on the Fido/Rogers bill itself:
  - **Domestic** (`ROGERS_DOMESTIC_BASE_RATE` **1.5%**, or `ROGERS_DOMESTIC_BONUS_RATE` **2%** once
    the "have ≥1 qualifying Rogers/Fido/Shaw/Comwave service" checkbox is on) applies to **all**
    eligible domestic (CAD) spend, not just spend at Rogers/Fido. `familySpend` (Rogers/Fido bill
    charges) is tracked as a **subset** of `domesticSpend` — it still earns the same flat rate as
    everything else. It is reported for information only — since the redemption bonus was dropped
    (see below) nothing prices off it.
  - **Foreign** (`ROGERS_FOREIGN_NET_RATE`, net **0.5%**) — the card pays 3% back on USD purchases,
    but Canada's standard 2.5% FX fee is already baked into the converted charge amount, netting
    +0.5% (owner-confirmed math, not derived; flat regardless of the qualifying-service checkbox per
    the card's terms). Read from `transactions.country` (the Merchant Country Code) via
    `loadCardRewardContext` (`app/actions/amex-cobalt.ts`) — **only Master-format card rows carry a
    real code** (§1); Amex/bank rows come back `null` and are treated as domestic
    (`isForeignCountry`), so the foreign-spend total is a floor, not exact, when the owner's Amex is
    used abroad.
  - **Annual cap** (`ROGERS_ANNUAL_CAP`, **$61,000**) — per the cardholder agreement, *"These cash
    back offers are available on the first $61,000 spent on your Account during your annual period.
    After that, your eligible purchases will earn cash back at the base rate of 1.5% until your Reset
    Date."* Both elevated offers stop there: domestic falls to 1.5%, and **foreign goes net negative
    at −1%** (`ROGERS_FOREIGN_NET_RATE_POST_CAP` = 1.5% − 2.5% FX) — past the cap the card actively
    costs money abroad, which the UI calls out. `cashbackFromSpend` is therefore **order-dependent**:
    it walks months in calendar order accumulating spend, and splits the straddling month's domestic
    and foreign amounts pro rata between the elevated and base rates. The cap is pro-rated to the
    observed window (`cap × monthsOfData / 12`) so a sub-year ledger isn't given a full year of
    headroom before being annualized back up. Exposes `annualizedSpend`, `hitsAnnualCap` and
    `capCostAnnual` (annual $ lost vs. an uncapped world) for the warning on the assumptions card.
    The **reset date is assumed to be the window boundary** — the real anniversary date isn't in the
    data, so a mid-year reset would shift which months fall on which side of the line.
  - Rates are assembled by **`rogersRates({ qualifying })`** rather than by hand, so no caller can
    set the elevated pair and forget the post-cap pair.
  - **No redemption bonus (rule change, Aug 2026).** Rogers used to pay **1.5x** when accumulated
    cash back was applied to a Rogers/Fido/Shaw/Comwave bill rather than taken as a plain statement
    credit. **That is gone.** Cash back is now worth face value however it is redeemed, and the
    qualifying-service rate lift (1.5% → 2%) is the *only* thing being a Rogers customer buys.
    - The whole mechanic was **removed from the model, not zeroed**: `ROGERS_REDEMPTION_BONUS`,
      `ROGERS_REDEMPTION_MULTIPLIER`, `redemptionBonusValue`, the `redeemTowardBill` /
      `redemptionCapMonthly` rate fields, `RogersAnalysis.annualizedRedemptionBonus`, the §24
      checkbox and the `oneCardQualifyingBill` / `twoCardQualifyingBillEach` options on
      `compareOneVsTwoCards` are all deleted. A flag left defaulting to off is a mechanic waiting to
      be switched back on by accident.
    - Consequences that follow, each documented at its own section below: **§25** — moving the
      *second* line to Fido now has no cash-back upside at all (one qualifying line already holds
      the 2% rate), so "both lines" is purely a plan-price question. **§26** — a second Rogers
      account earns **cap headroom and nothing else**, so it is worth exactly $0 until household
      spend passes $61,000/yr; `capGainAnnual === cashbackGain` by construction.
  - No annual fee. The one remaining checkbox and its caveats are shown directly on the assumptions/
    comparison cards, not just here — default **off** (today's no-Fido state).
- **Verdict** (`compareCards`): `advantage = cobalt.netAnnualValue − rogers.annualizedCashback`.
  **Keep Cobalt** when the advantage exceeds one month's Cobalt fee, **switch to Rogers** when it's
  a full month's fee under water the other way, **close call** in between (depends on the
  point-value assumption). Cobalt's standalone `netAnnualValue` (points value − fee) also exposes
  **break-even monthly spend** — how much you'd need to put on the card each month, at your actual
  spend mix, just to cover the fee, independent of Rogers.
- Dashboard widget shows the verdict badge, the annual advantage, both cards' headline numbers, and
  a 6-month sparkline of month-by-month advantage; links to the full tab (rendered with the Rogers
  qualifying-service checkbox at its off default, so the dashboard number is the conservative 1.5%
  case). The full tab adds the point-value slider, the Rogers assumption checkbox, a per-tier Cobalt
  spend/value breakdown, a "Cobalt vs Rogers World Elite" card with each card's inputs plus a
  12-month bar chart of monthly advantage, and the methodology notes above shown inline (so the
  model stays auditable without reading this file).

## 25. Switch to Fido? (`app/lib/fido-switch.ts`, `FidoSwitchCard.tsx`)

A break-even calculator on the same Accounts › Amex Cobalt tab, below the Rogers comparison, for a
real decision the owner is weighing: move one or both of two Koodo lines ($45.20/mo combined today)
to Fido and pay the Fido bill on the Rogers Mastercard for the §24 bonus rate.

- **`switchBothLines` toggles the scenario.** One line → the household keeps a re-quoted Koodo line
  alongside one Fido line. Both lines → Koodo is gone, the re-quote input disappears (there is
  nothing left to re-quote), and the phone cost is `fidoQuotedPrice × 2`.
- **Both lines is now purely a plan-price question.** One qualifying line already holds the whole
  card at 2%, and since the redemption bonus was dropped (§24) the second Fido bill earns nothing
  the first one didn't — it is just another charge at the ordinary domestic rate. So moving both is
  strictly more phone cost for zero extra cash back, and `breakEvenPrice` per line falls accordingly
  (on the owner's spend, $48.40 one line → $35.50 per line for both). It used to be able to win on
  the strength of a second redeemable bill; that route is closed.
- **`breakEvenPrice` is always per line**, and `linesOnFido` is echoed back on the scenario so the UI
  only says "per line" when that distinction matters. With both lines moved the ceiling is paid
  twice, so it necessarily sits well below the one-line figure.
- Originally modelled as one line only, on the owner's early note that two-line Koodo beats two
  single-line bills. With the redemption bonus gone that note is simply correct again: the
  both-lines scenario is kept because the owner still wants it priced, not because it can win on
  cash back.

**Only the plan price is hypothetical** — the spend the decision hinges on comes from real
statements. The value of switching is dominated not by the phone bill but by the **card-wide
1.5%→2% lift** on everything else: 0.5pp of a real month's spending dwarfs any cash back on a ~$25
bill. Getting that backwards was the original bug (see "Corrections" below).

- **Inputs — only the three hypothetical plan prices are typeable.** Everything the ledger already
  knows is derived, never asked for:
  - Current 2-line Koodo total (default `$45.20`, `DEFAULT_KOODO_TWO_LINE_TOTAL`).
  - **Re-quoted price for the line staying on Koodo** (default: half the total, flagged in the UI to
    be overwritten — Koodo's multi-line discount usually disappears at one line, so the honest number
    is normally *higher* than half).
  - Fido's quoted price for the moving line.
- **Other spend on Rogers /mo is derived, not an input** — `computePhoneSwitchSpendBasis`
  (`amex-cobalt.ts`) gives average monthly **non-phone, domestic** purchases over the trailing 12
  months, and the UI renders it read-only. Phone bills are excluded (`isPhoneBillMerchant`) because
  the calculator models them explicitly — counting them here would double-count; foreign spend is
  excluded because its net 0.5% rate doesn't change with qualifying status. The **"also cancel
  Cobalt" checkbox is the only thing that changes it**, switching the basis from `onRogersCard`
  (`source === 'master'`, §1) to `onAllCards` — because cancelling Cobalt is precisely what moves
  the rest of the spend onto the Rogers card. Known limitation: a second Master-format card in the
  ledger would inflate `onRogersCard`, so the UI states which basis and how many months are in play
  rather than hiding the derivation.
- **Rates are not inputs**: a Fido line makes the household a qualifying Rogers customer *by
  definition*, so the post-switch side is always `ROGERS_DOMESTIC_BONUS_RATE` (2%) and today's side
  always `ROGERS_DOMESTIC_BASE_RATE` (1.5%) — independent of the §24 "have a qualifying service"
  checkbox, which describes *today's*, pre-switch state.
- **The model** (`computeFidoSwitch`), symmetric on both sides so nothing is double-counted:
  - Today: `cashback = (koodoTwoLineTotal + otherRogersSpend) × 1.5%`.
    `netCost = koodoTwoLineTotal − cashback`.
  - After: `cashback = (remainingKoodo + fido + otherRogersSpend) × 2%`.
    `netCost = (remainingKoodo + fido) − cashback`. The phone bills earn the same rate as any other
    purchase — there is no longer anything special about paying a Fido bill with the card.
  - `monthlyDelta = todayNetCost − afterNetCost`, also surfaced split into its two drivers
    (`planCostDelta`, `cashbackDelta`) so the UI can show what's actually carrying the decision.
  - Both sides also respect the **$61k annual cap**: `monthlyCashback` annualizes, splits at the cap,
    and comes back to monthly. This is what stops the calculator promising unlimited upside — the
    break-even rises with the spend base only until the cap, then **plateaus** (at the owner's
    figures: $22.83 at $0/mo other spend → $38.14 at $3,000/mo → flat at **$48.40** once total card
    spend passes $61k/yr, because every marginal dollar past it earns 1.5% with or without Fido).
  - **Break-even is solved numerically** (60-step bisection on net cost, which rises monotonically
    with the Fido price). The annual cap makes net cost piecewise-linear, so a closed form would have
    to quietly ignore it; bisection is simpler and honest. Returns `Infinity` when even a $1,000 plan wins (a large enough spend base can do that).
- **Verdict**: **switch** when the monthly delta favours the move by more than $2, **stay** when it's
  worse by more than $2, **toss-up** in between (small enough to come down to porting hassle, not
  dollars).
- **Combine with canceling Cobalt** (checkbox): ticking it switches the derived "other spend" basis
  from `switchBasis.onRogersCard` to `switchBasis.onAllCards` (all cards' non-phone domestic spend —
  what would reach Rogers if Cobalt were gone). This is the *only* control over that figure, because
  cancelling Cobalt is the only thing that changes which spend lands on the Rogers card. The UI
  states which basis is live and over how many months. The "Combined annual impact" line then adds
  `cobaltCancelAnnualDelta = rogersAtBaseRate.annualizedCashback − cobalt.netAnnualValue` —
  deliberately the **base**-rate delta, because the qualifying-rate lift is already inside the
  scenario's own numbers; using the bonus-rate delta would count the same 0.5pp twice. It is also the
  honest figure for the warning line ("cancel Cobalt but stay on Koodo"), since without a Fido line
  there is no qualifying service and hence no 2%.

### Corrections (things this section got wrong first, so they aren't reintroduced)
0. **Rewards follow the card swipe, not the expense flow.** Gift-card loads (real supermarket
   swipes) were being dropped because §10c flips them to `transfer`, while `manual` gift-card
   *spends* (no card involved) were being counted. See `cardEligiblePurchases` in §24. Related:
   "Amazon" was mis-modelled as a 5x grocery merchant.
1. **"2%" is a whole-card rate, not a merchant bonus.** First modelled as extra cash back on the
   Rogers/Fido bill only. It is a rate upgrade on *all* eligible purchases, unlocked by holding any
   qualifying service — plus a separate 1.5x *redemption* bonus. §24 was rewritten accordingly.
2. **The lift needs a spend base, and the app already has one.** Even after (1), the break-even
   barely moved ($23.06 → ~$23.06) because the lift was applied to a `0`-defaulted, owner-typed
   spend field. It is now derived from real transactions, which is what makes the number respond.
   Later tightened further: it was briefly an *editable prefill*, which still implied the app didn't
   know the figure. **The rule is that anything already in the ledger is displayed, not asked for** —
   only genuinely hypothetical values (unquoted plan prices) get an input box.
3. **Today's Koodo bill also earns cash back.** The original formula compared *gross* Koodo cost
   against *net* Fido cost, overstating the switch. Both sides are now netted at their own rate
   (this correctly moved the no-other-spend break-even slightly *down*, to ~$22.83).
4. **The remaining Koodo line earns the new rate too.** It was previously excluded from post-switch
   cash back; it is domestic spend on the same card, so it now earns the 2%.
5. **`extraMonthlyBenefit` was divided by `(1 − rate)`** in the old closed-form break-even, inflating
   the lift by the cash-back factor. The bisection model has no such term.
6. **The elevated rates are capped at $61k of annual spend.** Modelled as unlimited at first, which
   overstated both the Rogers-vs-Cobalt comparison and the Fido lift for a heavy-spending year.

## 26. Two Rogers cards, one each? (`compareOneVsTwoCards`, `TwoRogersCardsCard.tsx`)

**The $61,000 cap is per Account, not per household.** Two primary cardholders means two accounts,
two caps, and up to $122,000/yr at the elevated rates. Rendered as a card inside
`/accounts/cobalt`, directly after §25.

- **The second card is free.** Rogers World Elite has no annual fee, so nothing in this model can
  make the *card* a cost. Any negative verdict is entirely `extraPlanCostMonthly` — the second Fido
  line. The card says so in those words, because a negative next to a fee-free card reads as a bug.
- **A second account earns cap headroom and nothing else** (rule change, Aug 2026):
  `capGainAnnual === cashbackGain` by construction, and the field is kept separate only because the
  card labels it. Below one cap the gain is **exactly** zero, since the rate is whole-card and
  identical on both accounts; a second card cannot rescue spend one cap already covered. Verified:
  `$0.00` at $30k and at exactly $61k of household spend, and above it the gain equals
  `spendRescuedFromCap × (2% − 1.5%)` to the cent.
  - It used to *also* earn a second redemption bonus — each account redeeming against its own Fido
    bill — which on the owner's real split was worth more than the cap effect and was what flipped
    the verdict to "worth it" (see corrections 9 and 12). **Rogers removed that bonus**, so the whole
    scenario now hangs on cap headroom alone: below $61,000/yr of household spend, a second Rogers
    account is worth $0 and the extra Fido line makes it a straight loss.
- **Both sides assume Amex is already cancelled** — the scenario only exists once all household
  spend is landing on Rogers. Both sides also assume a qualifying service, so both are priced at 2%.
- **Two accounts need two qualifying services**, so this assumes *both* Koodo lines move to Fido
  (the owner's framing). The marginal cost is therefore
  `extraPlanCostMonthly = fidoPricePerLine − remainingKoodoLinePrice`: the one-card plan pays for
  1 Fido + 1 Koodo, the two-card plan for 2 Fido. Both prices are the §25 inputs — `TwoRogersCardsCard`
  is rendered *by* `FidoSwitchCard` (not by `CobaltAnalysis`) precisely so those prices have one home.
- **That cost is netted, not gross** (`netExtraPlanCostAnnual`). The extra line is itself a charge on
  the card and earns the rate like any other purchase, so measuring its sticker price against net
  cash back would repeat §25 correction 3. It earns `rates.domestic` unless *both* accounts are
  already past their caps, since it lands on whichever still has headroom.
- **Not a checkbox in §25.** It briefly was — a "add a second primary Rogers card" tickbox nested
  under "also cancel Amex Cobalt", folding this gain into the combined total. The owner had it
  removed: it was disabled in its default state, so it read as broken UI, and three stacked
  conditional scenarios in one card is more than the card can carry. §26 now stands on its own and
  is purely informational.
- **`switchBothLines` in §25 changes this scenario's cost to zero.** With both lines already on
  Fido, a second account buys no extra line — it just splits the two bills the household already
  pays. `extraPlanCostMonthly` becomes 0, so the comparison is pure upside (all of it cap headroom,
  which is $0 below the cap). The two per-account qualifying-bill options this section used to
  describe went away with the redemption bonus.
- **Attribution by cardholder** — `computeRogersSpendByPerson` splits the same trailing-12-month
  eligible-purchase set (§24 `cardEligiblePurchases`) using `ctx.personById`, resolved from the card
  last-4 through `app/lib/cardholders.ts`. Names live only in `.env.local`; the model itself carries
  the neutral keys `self`/`partner`, so **no cardholder name ever reaches the DB or this public
  repo**. Both credit-card importers write a last-4 (`app/lib/csv.ts`), and the rows that never had
  one — bank/debit — are already excluded upstream, so the `?? 'self'` fallback should be unreachable
  in practice; it stays as the same safe default the rest of the app uses.
- **All three buckets share the household `monthsOfData`** (`bucketRogersSpend` takes it as an
  argument rather than deriving it). A partner active in only 6 of 12 months must not be handed a
  fuller pro-rated cap than the household window justifies.
- **`cashbackGain` is floored at 0.** Splitting spend across two accounts can never lose cash back —
  same rates, strictly more headroom — so a negative there would be a pro-rating artefact, not a real
  effect.
- **Foreign spend makes the second cap worth more.** Post-cap foreign is net −1% (§24), so the
  one-card scenario actively loses money abroad past $61k while two accounts keep it at +0.5%. In a
  test with $61k domestic + $20k USD each, the gain was $455.62/yr vs. $305.00 for the same domestic
  spend alone.
- **Verdict band is deliberately wider than the rest of the page** (±$120/yr, vs ±$2/mo in §25):
  running a second card *and* a second carrier account is real ongoing admin, so a near-wash is not
  worth doing.
- **Phone bills are held at their historical amounts.** Both scenarios have a Fido line and so are
  priced at 2% either way, so the carrier switch is identical on both sides and cancels out of the
  difference. It does shift the absolute totals shown.
- **Spend table** (`computeSpendMatrix`) — annualized purchase spend per cardholder per card source,
  plus both together. Purchases only; card payments, transfers and bank/debit rows excluded,
  gift-card loads included.
  `SOURCE_ORDER` is typed `ImportSource[]` and assigned into `SpendMatrix['sources']` (`CardSource`,
  redeclared in the client-safe core), so the two unions drifting apart is a compile error.

### §24 corrections (continued)

> **Corrections 7, 9 and 12 are historical.** They all concern the 1.5x redemption bonus, which
> **Rogers removed in Aug 2026**; the mechanic and every knob attached to it are gone from the model
> (see §24, "No redemption bonus"). They are kept because the *general* lessons still bind — a value
> the ledger cannot know must come from the scenario inputs (7), a fee-free card cannot produce a
> negative on its own (9), and a cap must be applied to the quantity the terms actually cap (12).

7. **The redemption bonus was capped by ledger data, so it silently did nothing.** The checkbox
   capped the bonus at `familySpend` — merchant-name matches for rogers/fido/shaw/comwave in the
   *existing* statements. The household is on Koodo, so there is no Fido bill to match and the cap
   was $0: ticking the box changed the total by exactly nothing while the UI advertised "+50%".
   Verified before/after on $2,000/mo of domestic spend at 2%: bonus went $0.00/yr → $180.00/yr with
   a $30/mo quoted Fido plan (`min($40 earned, $30 bill) × 0.5 × 12`). §25 never had this bug — it
   always passed `fidoQuotedPrice` as the qualifying bill; only §24 inferred it from the ledger.
   **The general rule, same as correction 2 in §25 but pointing the other way: a value the ledger
   cannot know must come from the scenario inputs, not from merchant matching.**
8. **Existing Rogers-family spend is deliberately excluded from the cap**, per the owner ("only the
   payment bonus against the Fido account"). If the ledger does contain such bills the assumptions
   card names the amount and says it isn't counted, so the choice stays visible rather than buried.

### §26 corrections

9. **The second account's own redemption bonus was missing.** `compareOneVsTwoCards` priced all
   three buckets with rates carrying no `redemptionCapMonthly`, so the cap fell back to `familySpend`
   — zero, for the same reason as correction 7. The two-card scenario therefore lost its *second*
   redeemable Fido bill, and the whole feature was reduced to the cap effect alone. On the owner's
   real split ($27,700 / $63,117) with a $45 line this understated the gain by $270/yr and turned a
   **+$145/yr "worth it"** into a **−$125/yr "stick to one card"**. The owner caught it from the
   outside: a fee-free card cannot produce a negative on its own.
10. **Gross plan cost was compared against net cash back**, exactly the asymmetry §25 correction 3
    fixed. The extra Fido line is spend on the card and earns the rate; `netExtraPlanCostAnnual` now
    accounts for that.
11. **A negative verdict needs its cause named.** Even once correct, "−$X/yr" beside a card with no
    annual fee reads as a bug. The card now states that the second card is free and that any negative
    is the phone line, with the sticker and netted line cost both shown, and points at the one input
    that removes it.

### §24 corrections (continued)

12. **The bill capped the redemption, when it actually caps the credit.** `cashbackFromSpend` used
    `min(earned, bill) × 0.5`, which lets a $600/yr bill absorb $600 of cash back and hand back $900
    of credit against it. The owner's worked example is the disproof: $20,000 of spend earns $400,
    and that $400 "completely wipes out a $600 Rogers bill" — $400 redeemed *buys* $600 of bill. So
    the ceiling on what you can redeem is `bill / 1.5`; past that there is no bill left and the
    remainder falls back to a plain 1x statement credit.
    - Now `redemptionBonusValue(earned, bill)` — a single exported helper used by both
      `cashbackFromSpend` (§24/§26) and `monthlyCashback` (§25), which had the same bug.
    - **The bonus on a bill of B can never exceed `B / 3`** (`B/1.5 × 0.5`), so a $600/yr Fido bill is
      worth at most $200/yr no matter how much is spent on the card. The old formula plateaued at
      `B / 2` = $300/yr, which is the ~$300 swing the owner spotted.
    - Verified: at $20,000 spend and a $600 bill the model now credits exactly $600.00 against the
      bill; the credited amount is clamped at the bill for every spend level tested up to $91k.

## 27. Keep Amex, but switch to 2%? (`app/lib/keep-amex.ts`, `KeepAmexAt2Card.tsx`)

**The Fido line is not exclusive to cancelling the Cobalt.** It makes the household a qualifying
Rogers customer, which lifts the *card* to 2% on everything — Amex in the wallet or not. §24 asks
"Cobalt or Rogers?", §25 asks "is a Fido line worth it?"; neither answered the owner's actual
question: *if I get the Fido line and keep the Cobalt anyway, how much is that costing me?*
Rendered as a card inside `/accounts/cobalt`, between §25 and §26.

- **Three futures, one baseline.** Both scenarios are annual deltas against *today* (two Koodo lines,
  Rogers at 1.5%, Cobalt kept), so their difference is exactly the price of keeping the Cobalt:
  - `keepAnnual` = `computeFidoSwitch` with `otherRogersSpend = spendOnRogersCard` — only the spend
    already on the Rogers card gets the lift, because the Amex spend stays on the Amex.
  - `cancelAnnual` = the same with `otherRogersSpend = spendOnAllCards`, **plus**
    `cobaltCancelAnnualDelta`.
  - `costOfKeepingAmex = cancelAnnual − keepAnnual`. Positive = cancelling is ahead by that much.
- **`cobaltCancelAnnualDelta` must be the base-rate (1.5%) figure**, the same value §25 uses for its
  "also cancel Cobalt" line. The 0.5pp lift on the Amex spend is already inside
  `cancelAmex.annualDelta` (it prices the switch against `spendOnAllCards`); adding a bonus-rate
  delta on top would count the same half-point twice — §25 correction 3 in a new place.
- **The Fido line cancels out.** Its plan cost and the 2% rate it unlocks are identical on both
  sides, so the gap is purely: Amex points + fee vs. 2% on the Amex spend. The card says this in words,
  because a reader who has just typed three plan prices will assume they drive this number.
- **The cap can favour keeping the Amex.** Keeping it leaves less spend on the Rogers card, so the
  $61,000/yr line bites later. `spendPushedPastCap` is the annualized spend that *only* the cancel
  path pushes past the cap (earning 1.5% instead of 2%), and the card surfaces the three states —
  neither path near the cap, only the cancel path over, both over. Both paths include the post-switch
  phone bills in the card-spend total, since those ride the card too.
- **Verdict band ±$120/yr**, matching §26 rather than §25's ±$2/mo: under $10/mo the Cobalt's
  non-cash perks (transferable points instead of cash back, travel insurance, Amex Offers) are a
  plausible tiebreak, and the app does not price those.
- **Independent of §25's "also cancel Cobalt" checkbox.** The point is to show both sides of that
  choice at once, not to make the owner toggle between them and hold two numbers in their head.
- **Moves with the point-value slider**, since `cobaltCancelAnnualDelta` is derived from the Cobalt
  analysis priced at the current ¢/point.

---

## 28. Claude connector — ask questions from claude.ai (`/api/mcp`)

A remote **MCP server** so the owner can ask Claude (claude.ai, desktop or mobile apps) free-form
questions about spending and income ("did I pay the RV storage this month?", "did both cards get
paid?", "how much did we spend on dining since September?"). **Read-only and deterministic**: the app
runs no model here. Claude calls tools that return plain numbers and rows.

### Endpoints (all whitelisted in `proxy.ts`, each with its own auth)
- `POST /api/mcp`: Streamable-HTTP MCP, stateless JSON-RPC (`initialize`, `tools/list`,
  `tools/call`, `ping`). Without a valid bearer token it returns **401** with
  `WWW-Authenticate: Bearer resource_metadata=…`, which starts Claude's OAuth flow.
- `/.well-known/oauth-protected-resource[/api/mcp]` (RFC 9728) and
  `/.well-known/oauth-authorization-server` (RFC 8414): metadata.
- `POST /oauth/register` (RFC 7591 dynamic client registration). Only Claude's callbacks
  (`https://claude.ai|claude.com/api/mcp/auth_callback`) are accepted, plus `http://localhost`
  outside production for the MCP Inspector.
- `/oauth/authorize`: consent page. It **always asks for the master password**, even when a session
  cookie exists, and it shares the login brute-force throttle (`app/lib/rate-limit.ts`).
- `POST /oauth/token`: `authorization_code` (PKCE S256 mandatory, public client) and
  `refresh_token` (rotated on every use).

### Tokens (`app/lib/mcp/tokens.ts`): stateless, no table
client_id, auth code (2 min), access token (1 h) and refresh token (1 yr) are all HMAC-signed JSON.
The key is **derived** from `SESSION_SECRET` with the label `mcp-oauth-v<MCP_TOKEN_VERSION>`, never
the raw secret, so an MCP token can never be used as a web-session cookie or the reverse.
**Revoke every connection** by setting or bumping `MCP_TOKEN_VERSION` (default `1`) in Vercel env and
redeploying. Claude then has to reconnect and the password is asked again.

### Tools (`app/lib/mcp/tools.ts`), same semantics as §1/§4/§6
- `get_budget_context`: today, sources, data freshness per source, last sync runs, live balances,
  cardholder names (from env, §4b), categories, and **payment plans** (§29: spread, counted, left,
  monthly, months, transaction ids — every other tool reports transactions as posted).
- `search_transactions`: row search (date range, text over description/merchant/**note**, merchant,
  categories, sources, flows, absolute-amount range, direction, cardholder, exclude special).
  Includes card payments and every flow by default, so "did I pay X" questions work.
- `summarize_spending`: totals grouped by up to two of category/merchant/month/year/source/
  cardholder/flow. **Card payments are always excluded**, default flow is `expense`, refunds net
  (signed sum), effective category = txn override ?? merchant default. For a plain by-category
  expense summary it also returns **category credits** and `net_after_credits` (§6), so the numbers
  match the dashboard tiles.
- `describe_schema` + `run_readonly_sql`: an escape hatch for anything else (goals, projects,
  investments). One `SELECT`/`WITH` statement, wrapped as a subquery (a data-modifying CTE is
  illegal there), run in a Neon **READ ONLY** transaction with an 8 s `statement_timeout`, max
  500 rows.
- Cardholder only exists for card rows (`master`/`amex`). Bank rows report `null` / `(bank)`.

### Setup
claude.ai → Settings → Connectors → **Add custom connector** → URL `https://<deployment>/api/mcp`
→ Connect → enter the master password. No new env vars are required (`MCP_TOKEN_VERSION` is optional).

## 29. Payment plans (`/plans`)

A big purchase that belongs to later months — a trip next year, a new appliance — is paid in
full the day it posts, which makes *that* month (and that year's net-zero target) look terrible
even though the cost belongs to the future. A **payment plan** moves those charges out of the
month they were paid and counts them back as spending, in parts, over the months the owner
chooses. The card is still paid as normal: a plan changes **budget timing only**, never a
balance, a bill or a card statement.

Engine (pure, unit-tested): `app/lib/payment-plans.ts` + `payment-plans.test.ts` (`npm test`).
DB layer (auth-free, also run by the sync ingest): `app/lib/payment-plans-store.ts`. Actions and
loaders: `app/actions/payment-plans.ts`. UI: `PaymentPlanDialog.tsx` (Activity → Select → 💳 Move
to payment plan, and the project page's 💳 Spread this trip over months), `PaymentPlansView.tsx`
(`/plans`), `PaymentPlanDetail.tsx` (`/plans/[id]`), `PlanNoticesBanner.tsx`,
`PlansOutstandingStrip.tsx`, shared bits in `PaymentPlanBits.tsx`.

### Tables (`db/schema.ts`)
- **`payment_plans`** — name, emoji, `category_id` (what every instalment counts as; defaults to
  the charges' dominant category), `mode` (`amount` = fixed `monthly_amount`, end computed;
  `end` = fixed `end_month`, amount computed), `start_month`, `paused_after`, `suggestion_note`
  (the one-line why when the amount came from the app's suggestion), `project_id` (linked
  project), note.
- **`payment_plan_items`** — the charges (and refunds) in a plan. `moved_amount` = the share the
  plan spreads, snapshotted (see *Drift*). `transaction_id` is **unique** (a transaction can be
  in **one** plan at most) and `ON DELETE SET NULL`, so an undone import leaves the snapshot for
  the reconcile to remove *with a notice* instead of silently shrinking the plan. `added_via` ∈
  manual / project / refund / split; `label` keeps the merchant name for notices.
- **`payment_plan_entries`** — what the plan has already counted: `scheduled` (a month frozen
  before a change), `extra` (a lump sum paid early), `credit` (overpayment handed back,
  negative). Unique per (plan, month, kind); writes are idempotent.
- **`payment_plan_events`** — the plan's history, one plain sentence per change. `automatic`
  marks changes the app made by itself; with `notify` they also surface on the dashboard and
  `/plans` until `seen_at` is set (DB-backed, every device).
- **`payment_plan_dismissals`** — "not part of this plan": charges the owner removed, refunds
  rejected, a linked project's existing members the owner chose not to bring in. The linked
  project sync and the refund matcher never put these back; adding one by hand clears it.

**Payments are never stored as transactions.** Every instalment is derived from the terms +
entries, so nothing can be duplicated by a re-sync, and deleting a plan leaves no residue.

### The accounting rule
For a planned transaction with amount `a` and goal money `g` already covering it (§10b "Pay with
goal"): **`moved = max(0, a − g)`** for a charge, **`moved = a`** (negative) for a refund. Then:

1. **The original month stops counting it.** In `loadAllFlows` (`applyPaymentPlans`) the row
   keeps its date but its amount becomes `a − moved` — usually **$0**, or exactly the
   goal-covered part, which stays netted by its Goal Spend income in the same month. The row is
   kept (not dropped) so the month still "has" the transaction: the anchor (§5), the as-of day
   and availableMonths can never move backwards because a charge was planned.
2. **Each active month carries its instalment.** A virtual `expense` row per plan month and
   entry kind, dated the **1st**, in the plan's category, merchant "Payment plan · <name>",
   negative id, `synthetic: true` (never moves the anchor) and tagged `plan`. Emitted only up to
   the **analytics anchor month**; later months exist only in the plan's schedule.
3. **Nothing disappears.** `Σ instalments = Σ moved = principal`, so total spend over the plan's
   life is unchanged — only *when* it counts moves (asserted in the tests).
4. **The net never hides it.** Money moved into a plan is already spent, so the **Net trajectory
   (Year)** card ends with "💳 Payment plans: $X left" (= Σ remaining across plans), and `/plans`
   leads with "Still to count".

Because `loadAllFlows` is the one loader every budget view reads, the rule reaches the net
trajectory, month burndown ("Where am I this month?"), month recap, category tiles, Budget,
Income, Cash-flow Sankey, 50/30/20, runway burn, Net-Zero goal, surplus prompt, Goals hero,
monthly/yearly recaps, custom reports and the push digest with no per-page code. Consumers that
model **real money movement** read `loadRawFlows` (rows as imported) instead: card rewards
(Amex Cobalt / Rogers / Fido / two-cards, §24–§27), the bills calendar and reminders (§19), the
cash-flow "safe to move" schedule (§14), the subscriptions page and renewal warnings (§18). The
dashboard gets both views from one read (`loadFlowViews`).

### Unavoidable, not discretionary (the decision)
An instalment is a **known, fixed commitment made months ago**, so it is treated like a fixed
bill everywhere "discretionary vs unavoidable" matters:
- **F** (`monthlyUnavoidable`) gets one `plan` line per plan for the month (linked on Budget /
  Settings); the fixed-category line skips instalments so a Home-category plan can't double F.
- The **burndown/pace and month recap** exclude instalments from discretionary spend (they are
  `synthetic`, like goal-funding rows) — so the discretionary pool `X = B − F` shrinks by the
  instalment while the burn line doesn't count it twice.
- **Budget cap B** is unchanged in form: `B = I + (completedBaseline − target)/R`. Planned
  charges simply leave `completedBaseline`'s months and instalments enter the months they're due
  — exactly like any other expense. (In December this is the whole point: moving a $761 November
  charge into a plan raised December's cap by $761 and F by the $200 December instalment.)
- **Category goals**: each category gets this month's instalments as `planned` — a **locked
  floor** added on top of the owner's own goal (`goal = (saved ?? suggestion) + planned`; the
  slider can't go below it). Saved goals store the goal **without** the instalments, so the floor
  vanishes by itself when the plan ends. Averages and suggestion bases (`avg2`, `avgYear`,
  `avg12`, the seasonal proposal) leave instalments out; `suggestGoals` takes them off the top
  like a fixed bill. `currentMonthActual` includes them, so the dashboard tile, the Budget bar and
  the plan all agree (a $0 Travel goal + a $500 Travel instalment shows $500 / $500, not red).
- **Pace alerts** (§B5) extrapolate only the non-instalment part:
  `projected = planned + (actual − planned) / asOfDay × days`.
- **Effort signals** in the monthly / yearly recaps (best & worst category, discretionary spend,
  top merchants, no-spend days) leave instalments out; the money-in/out and net figures keep them.
- **Purchase stats** (`buildOverview` count, average, merchants, biggest purchases, weekday mix,
  concentration) and merchant insights (new merchants, unusual purchases) skip instalments — a
  slice of an earlier purchase isn't a purchase. Totals and category tiles include them.

### Modes, schedule and rounding (`computeSchedule`)
All arithmetic is in integer cents. Let `base` = the last frozen month (or the month before
`start_month`) and `R = principal − Σ entries` the balance not yet counted.
- **Fixed monthly amount** (`amount`): `n = ⌈R / A⌉` instalments of `A` after `base`; the last is
  `R − A·(n−1)` (smaller). The end date is computed.
- **Finish by** (`end`): `N = end − base` months; each instalment `⌊R / N⌋`, the last
  `R − ⌊R/N⌋·(N−1)` — it **absorbs the leftover cents** and is never smaller or negative. If the
  end month has already been counted (`N < 1`), the whole balance lands in the next month and the
  end moves by one.
- **App suggestion**: stored as an `amount` plan. `free = I − typicalSpend − otherPlans`, where
  `I` is the budget's own expected income (`expectedIncome`, same as B), `typicalSpend` the
  **median** monthly spend over the last 6 complete months **with the selected charges left
  out**, and `otherPlans` the average monthly load of existing plans over the next 12 months. If
  `free ≥ $50`: half of it, rounded up to $10, capped at 24 months. Otherwise: spread evenly over
  12 months (at least $50/mo), and the reason says there's no surplus. The one-line reason is
  shown in the dialog and kept on the plan.
- Start month defaults to **next month** and can't be a month that's already over.
- Plans cross years freely; several plans can overlap (the suggestion accounts for the others).

### Recalculation: past months are never rewritten
Every change to a plan's charges or terms first **freezes** each month from the start through the
current calendar month (Toronto) at the value it was counted at (`monthsToFreeze`), then applies
the change; only the months after are recomputed. The current month counts as charged (its
instalment is dated the 1st), so automatic changes apply **from next month on**.
- **Charge added** (dialog "Add to existing", plan page search, linked project, split part):
  `amount` mode → the end date moves; `end` mode → the payment moves. Removing a charge does the
  opposite. Either way the history gets a sentence, e.g. *"Payment went from $500 to $640 starting
  Feb 2027 because Hotel X ($1,000) was added."* / *"End date moved from Feb 2027 to Mar 2027
  because Jack Of Sports ($223.74) was added to project Montreal."* / *"Payments stay at $200;
  the last one (Mar 2027) went from $161.16 to $61.16."* — never a silent change.
- **Overpaid** (charges removed after paying, a refund on a finished plan): the difference
  `Σ entries − principal` is booked as a **credit** in the current month, so total spend stays
  exact. Removing *every* charge leaves an "empty" plan whose past months keep what they counted
  and whose credit balances them; delete it to erase it entirely.
- **Edit terms** (mode / amount / finish month): apply from next month. Exception — a plan that
  hasn't counted a *past* month yet (`start_month ≥` this month) can be reshaped entirely, this
  month included, and only such a plan can move its **start month** (never into a month that's
  over: the dialog/edit form don't offer it and the server rejects it).
- **Pause**: no instalments after this month until resumed. **Resume**: the skipped months stay
  frozen at $0 and payments restart next month; an `end` plan's finish month moves by the months
  skipped, so a pause postpones instead of squeezing the payment.
- **Pay off early**: a lump sum (`extra`) counts as spending this month and comes off the
  balance — `amount` plans end sooner, `end` plans get a smaller payment; paying everything
  completes the plan.
- **Delete**: the one action allowed to touch past months — every charge goes back to its
  original month and every instalment disappears, with a confirmation that lists both. Optionally
  undoes the goal payments the plan itself made (below).

### "Already covered" — the goal ledger, not a parallel mechanism
The dialog's optional covered amount + source goal books ordinary **Pay with goal** entries
(§10b): `spendFromGoal` per charge, biggest first, each capped at what the charge still owes and
what the goal holds — negative contribution + offsetting Goal Spend income **dated on the charge
and filed under its category** (so that part nets out of its own month's tile too), note
`Payment plan #<id> · <name> — <merchant>` (the id is how delete finds exactly this plan's goal
payments). The plan then spreads only `moved = a − g`. E.g. an $8,000
trip with $3,000 from "Travel 2027": the goal drops by $3,000, December nets that $3,000 to zero,
and $5,000 is spread over 2027. The plan page lists the coverage; deleting the plan offers to give
the plan-made goal payments back (ticked by default).

### Drift: a planned transaction changed underneath the plan
`moved_amount` is a snapshot, so a plan only changes through a recorded, past-month-safe step.
`reconcilePlanItems` re-derives each item from its live transaction and folds any difference in
(freeze first, then a notice): a goal payment added/undone on a planned charge (shares change), a
charge re-flagged as transfer/income or loaded onto a gift card (it leaves the plan), an undone
import (the charge is gone). Split bookkeeping is silent: a split part **inherits** its parent's
plan and the parent's share shrinks by the same amount, so payments don't move
(`inheritSplitMembership`); unsplitting folds back the same way.

### Linked project
A plan can link one project (plan page → Linked project, or by starting the plan from the project
page — next section). From then on every transaction added
to the project (Activity "Add to project", the project's search / suggestions / auto-fill, the
camping sync) joins the plan with an **automatic** notice, recalculating from next month on. A
charge that joined *because of* the project leaves when it's removed from the project. Linking
asks whether to move the project's existing charges in now; if not, they're recorded as
dismissals so only later additions arrive. Unlinking stops auto-adding (charges already in stay).
The project page shows "💳 Linked to payment plan …". The sync's decision for one plan is pure
(`linkedProjectCandidates` / `linkedProjectChanges`): members the plan hasn't seen and wasn't told
to leave out join unless they can't (another plan, a card payment…); `added_via = 'project'`
items whose transaction left the project are removed. Because `added_via` doesn't say *which*
project, linking (from either place) first turns `project` items that aren't members of the newly
linked project — charges that came in through an earlier link to another project — into `manual`
ones (`itemsToDetach` / `detachForeignProjectItems`): they stay in the plan instead of being read
as members that left the new project.

### Starting a plan from a project — "💳 Spread this trip over months"
The project page header (next to Edit; on a phone, its own full-width row under the header)
offers **💳 Spread this trip over months** while the project has members and no linked plan. Once
a plan follows the project it becomes **"💳 In payment plan: <name> →"**, a link to the plan
("+N more" when several plans follow it). The button opens the same dialog as Activity
(`PaymentPlanDialog` with `project`), loaded by `loadProjectPlanDialogContext` from the project's
**confirmed members** — not dismissed, not waiting for review: exactly what its total counts.
- **Every eligible member starts ticked.** The owner unticks what stays out (e.g. groceries
  bought during the trip) row by row ("Pick charges one by one") or a whole category in one tap
  (category chips with an all / some / none box; All · None for everything). Members that can't
  join — already in another plan, card payments, income, transfers, $0 rows, goal rows — show
  greyed with the reason. Refunds start ticked like charges and lower the plan; a goal-covered
  part stays in its month exactly as in *Already covered* below.
- The charges line reads "N of M charges · $total" and the preview "**$X to spread**", live over
  the ticked charges. Name and icon are prefilled from the project (its name and emoji; changing
  the category keeps the project's emoji). The suggestion's "typical month" leaves the whole
  project out — the trip is what's atypical.
- **New plan** (`createProjectPaymentPlan`). The server re-reads the members and applies
  `planProjectSpread` (pure, unit-tested): every eligible member joins **except the unticked ids
  the dialog sends** — so a charge that reached the project while the dialog was open still joins,
  as it would right after linking. Items are stored with `added_via = 'project'` (they leave the
  plan if they leave the project). Unticked eligible members become **dismissals** ("not part of
  this plan"), so the link never pulls them in. Members that couldn't join are skipped — neither
  added nor dismissed — exactly like linking from the plan page, so one freed later (its other
  plan deleted) arrives with the next sweep. Then the project is **linked**. The order is the
  safety: plan created unlinked → goal coverage → items → dismissals → link, so a sweep running
  in between can never add an unticked member. History: *"Created from project Lisbon 2027 with 42
  charges ($6,480) — $6,480 spread as $540/mo from Jan 2027 to Dec 2027 (12 months)."* then
  *"Linked to project Lisbon 2027 — anything added to it from now on joins this plan
  automatically. The 5 charges left out stay in their months."*
- **Add to existing** (`addProjectToPaymentPlan`): the same selection joins through the usual
  freeze-then-recalculate path (`changePlanItems`, e.g. *"… because Air Canada and 41 more
  ($6,480 in all) from project Lisbon 2027 were added."*). A plan **with no project** gets linked to
  this one (unticked members dismissed first, like a new plan). A plan that **already follows
  another project** keeps that link — a plan follows one project — so these charges join by hand
  (`added_via = 'manual'`, no dismissals) and the dialog says later ones won't follow.
- After confirming, the page shows *"✓ Created Lisbon 2027. $6,480 now counts as $540/mo from Jan
  2027 to Dec 2027. Charges added to Lisbon 2027 later join it automatically. View plan →"* and the
  header switches to the plan link. Demo: the demo project shows its link to the demo plan.

### Refunds on planned charges
A refund (negative expense, not in a plan) from a merchant that has a charge in a plan, dated on
or after it (≤ 365 days), is **attached automatically** when it can only belong to that plan:
exactly one plan has charges there, the refund fits within them (net of refunds already in), and
the merchant had no other purchase in between. Otherwise it's offered on the plan page under
**Possible refunds** (Add to plan / Not related). Either way the refund's month stops counting
it and the plan's coming payments drop — with a notice.

### When the sweep runs (`runPaymentPlanSweep`)
Linked projects → refunds → drift, after every import (`runAutoFillForAllProjects`, both the
upload and the sync API), after project membership changes, after an undone import, and at the
top of the dashboard and `/plans` pages (catches writes made outside the app, e.g. the camping
sync). Cheap no-op without plans; never throws. Concurrent sweeps are safe: inserts are
`ON CONFLICT DO NOTHING`, updates are conditional on the old value, and only the sweep that
actually applied a change records its notice.

### Activity, search, connector, demo
- Activity rows in a plan show **"💳 In plan: <name>"** (links to the plan); the summary line
  adds "$X in payment plans"; the select bar shows the selected total and **💳 Move to payment
  plan**. Card payments, income, transfers, goal rows and charges already in a plan can't join
  (the dialog greys them out with the reason).
- Global search finds `/plans` and its sections (FEATURE_INDEX) and plans by name (`plan` tag).
- The Claude connector (§28) reports transactions **as posted**; `get_budget_context` lists the
  plans (spread, counted, left, monthly, months, transaction ids) so answers can reconcile with
  the dashboard.
- Demo: one synthetic plan ("Italy 2025 flights") built from the demo British Airways charge,
  applied to the demo flows through the same engine; writes are blocked by `requireAuth`.

Run after pulling this change: `npm run db:push` (adds `payment_plans`, `payment_plan_items`,
`payment_plan_entries`, `payment_plan_events`, `payment_plan_dismissals`; no seed change).

## 30. Funding (`/funding`)

Money a program gives the household for **one purpose** (a grant for a child's services, a
reimbursement program…): it has to be spent on that purpose inside a window and **proven with
receipts**, and records must be kept for years. None of it is the household's own money, so it
must never inflate income, never look like spending, and never look like a cushion.
Engine: `app/lib/funds.ts` (pure, tested in `funds.test.ts`); database layer:
`app/lib/funds-store.ts`; actions: `app/actions/funds.ts`. Code and docs stay generic — the
program's real name only ever lives in the database (the fund's `name`).

### Data
- `funds` — one funding period: `name`, `emoji`, `color`, `approved_total` (what the program
  granted for the period — the money may arrive in several payments), `start_date`, `spend_by`
  (default: one year minus a day), `retention_years` (default 7, counted from `spend_by`),
  `held_in` (`scotia` | `tangerine` | `elsewhere`: where the unspent money sits), `note`, `archived`.
- `fund_items` — a transaction tagged to a fund, `role` = `funding` (money in: a deposit, signed
  negative) or `spend` (what the fund paid for; a refund is a negative spend). One fund per
  transaction (unique `transaction_id`). A snapshot (date, label, amount) and the bank
  `external_id` keep the record and its receipts when the row is deleted by an undone import
  (`transaction_id` → null); the next import re-links it by `external_id`
  (`reconcileFundItems`, which also refreshes snapshots). `added_via` (`manual` | `rule`) and
  `needs_review` (auto-tagged, waiting for a human "yes").
- `fund_receipts` — the receipt files themselves (photo/PDF, base64 in Postgres, sha256-deduped
  per item), so they're private behind the login and inside every dump. `ON DELETE RESTRICT`:
  an item with receipts can't be deleted — untag refuses until its receipts are deleted.
- `fund_rules` — "always tag this provider": `merchant_id` + `role`, plus the bank `description`
  for catch-all labels (E-Transfer Out, Bank Withdrawal, Cheque Withdrawal, Other Deposit) and the
  exact `amount` when even that description is generic (Scotia's "withdrawal · Free Interac
  E-Transfer" is the same text on many payments; Tangerine names the payee, so its description
  alone is specific). "Generic" = ≥ 3 other rows of that merchant with that description and ≥ 2
  different amounts.

### The accounting rule (never mess up normal income/spend)
- The fund **covers charges up to `max(approved, received)`, oldest first**. A refund goes back
  to the fund whole and frees room for later charges. A tagged charge past the cap is split by
  the engine: the covered part leaves spending, **the overflow keeps counting as normal spending**.
- Covering up to the **approved** total (not just what arrived) is deliberate: the program pays
  in parts as the money gets spent, so the household fronts the gap for a while. The card shows
  "You've fronted $X — the next payment covers it" instead of flipping charges into the budget
  and back out when the next payment lands. Without an approved total only what arrived is covered.
- Budget view (`loadFlowViews` → `applyFundMarks`, after payment plans): a tagged deposit and the
  covered part of a charge drop to **$0** in place (date unchanged, so the anchor month never
  moves). Every page on `loadAllFlows` follows: dashboard, budget, trajectory, Income, Sankey,
  recaps, surplus allocation (so a deposit never shows up as a December surplus to invest).
  `loadRawFlows` keeps amounts as imported and only attaches the `fund` mark.
- Real-money models stay as posted (card rewards, bills calendar, subscriptions), except the
  **cash-flow schedule** (`inferSchedule`), which skips fund rows entirely: fund deposits aren't
  pay and fund charges aren't the household's bills.
- **Restricted cash.** Unspent fund money (`received − covered spend`, never negative, as of a
  date) sitting in a tracked chequing account is not the household's: the **Emergency Fund**
  total and its history subtract it (shown as its own "… money in Scotia −$X" line, the bank
  balances stay real), so **runway** follows; **safe-to-move** subtracts it from that account's
  balance ("after $X of fund money held back"); **net worth** subtracts it from chequing. A
  fund kept `elsewhere` or archived holds nothing back.
- The dashboard "categorize Other" banner and the new-merchants insight skip fund rows at $0.
- A charge can't be both: payment plans refuse fund-paid charges ("paid by a fund") and the tag
  refuses charges in a plan, charges already paid with goal money, card payments, goal rows and
  internal transfers out (a transfer-flow deposit *can* be fund money).

### Tagging (the owner's two jobs: mark, attach)
- **Activity** row → ⋯ → **"💙 Mark as <fund>"**: what it was for (optional), and **"Always tag
  <provider>"** (on by default; shows exactly what will match, e.g. "E-Transfer Out of exactly
  $120.00 (“…”)"). Then the receipt can be attached right there. Tagged rows carry a badge:
  "💙 <fund> · 📎 receipt missing" (red) / "· 📎 2" / "money" / "auto — check". Only part of a
  charge? Split it first (Activity ⑂ Split), then mark the fund part.
- **Dashboard prompt** (§10 inbound/withdrawal reviews): an unknown deposit offers "<fund>
  money" per active fund (or "Program funding…" → new fund prefilled from that deposit); an
  e-transfer out / withdrawal offers "Paid by <fund>". Tagging resolves the pending review.
- **Auto-tag on import** (`applyFundRules`, in `ingestStatement` right after the amount rules):
  a new row matching a rule *inside the fund's window* (and of the rule's role — a deposit rule
  never tags a charge) is tagged with `needs_review = true`. It counts immediately, is left out
  of the transfer/withdrawal/inbound review queues, and one push goes out per import ("Camp
  $300 was tagged — add the receipt", "$X arrived — $Y left to spend"). Most specific rule wins
  (amount + description > description > merchant), then the newest. Attaching a receipt or
  "✓ Yes" confirms it; "Not <fund>" untags it.

### Forcing the receipts
A charge (positive spend) with no receipt is **missing** until one is attached — no waiver:
red box with inline 📎 Attach on the dashboard card, a NotificationBell item (id carries the
count, so a new one re-badges), a digest line `📎 <fund>: N receipts missing` that also flips the
digest to ⚠️ (`alert`), and the Activity badge. The digest also shows `⏳ <fund>: N days left, $X
to spend` in the last 60 days of the window. Photos are shrunk in the browser (≤ 2000 px JPEG)
before upload; the Server Action limit is 4 MB (`next.config.ts`), files over 3.8 MB are refused.

### Dashboard card (`FundingWidget`, `#funding`)
Full width right after the action banners, one per active fund, built so anyone in the family
can run it: **Left to spend** (big), of approved · % used, Received / Spent / To come, progress
bar, deadline countdown, "spend about $X/month to use it all by <date>", recent pace (fund-paid
spend over the last ≤ 90 days, after ≥ 14 days) and a ⚠️ when that pace would leave ≥ $100
unused, the fronted / overflow lines, missing receipts, auto-tagged items to confirm, recent
activity, and a footer with the receipt count, the keep-records-until date and the Google Drive
status (latest `backed_up_at`).

### Pages
- `/funding`: the cards, **New fund** (also `?new=1&txn=<id>` from a deposit: that deposit
  becomes the first payment), archived funds, **How funding works**.
- `/funding/[id]`: the card, **Fund ledger** (filters: all / missing receipt / money received;
  receipts open via `/api/funding/receipts/[id]`, session-only, 404 in demo; edit what-for/note,
  delete a receipt, untag), **⬇ Expense report (CSV)** (`/api/funding/[id]/report`: every charge
  by provider with a subtotal per provider, what for, receipt file names and status, then the
  money received), **More like this?** (untagged rows from rule providers inside the window),
  **Auto-tag rules** (stop a rule; a renewal can continue another fund's rules), **Fund settings**
  (archive when the period is closed — records stay).

### Records & backup
`sync/backup/backup.sh` (weekly + `npm run backup`) runs `sync/backup/fund-export.ts` after the
dump: every receipt as a plain file under `gdrive:BudgetBackups/Funding/<fund> <start>/receipts/
<year>/<date> <provider> $<amount> (item N, receipt M).<ext>`, plus `expense-report.csv` and
`about.txt` (terms, totals, keep-until date). `rclone copy --checksum` only adds/updates —
**never pruned** (the 12-dump retention doesn't apply), file times = upload time so unchanged
receipts aren't re-sent. On success every exported receipt gets `backed_up_at`. An export
failure reports the backup as failed (dashboard banner), though the dump itself was uploaded.

### Connector, search, demo
- Claude connector (§28): transactions as posted; `get_budget_context.funds` lists each fund
  (approved, received, spent, left, to come, window, days left, keep-until, receipts missing,
  deposit/spend transaction ids).
- Global search: FEATURE_INDEX entries for the page, card and sections; funds by name (`fund` tag).
- Demo: no funds (loaders return empty), receipts never served; writes blocked by `requireAuth`.

Run after pulling this change: `npm run db:push` (adds `funds`, `fund_items`, `fund_receipts`,
`fund_rules`; nothing else changes).
